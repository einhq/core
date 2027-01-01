/**
 * PG tier: connections PostgreSQL ends, as at a restart or a failover. Gated by EIN_TEST_PG.
 *
 * Real connections ended with `pg_terminate_backend`: an error nobody hears ends the test process
 * itself, as it would EiN's.
 */

import { assert, assertEquals, assertFalse, assertRejects, assertStringIncludes } from '@std/assert';
import type { Pool } from 'pg';
import { RouterManager } from '../../../managers/router/mod.ts';
import { PgLogRegistry } from '../../../registries/log/mod.ts';
import { TrackRegistry } from '../../../registries/track/mod.ts';
import { PG_URL, pgTest, pgTestContext } from '../../../testing/gates.ts';
import { PATIENCE_MS } from '../../../testing/mod.ts';
import { PgListener } from '../listener.ts';
import { isOutage, throughOutage } from '../lost-connections.ts';
import { PriorityPool } from '../priority-pool.ts';

/** A pool whose connections `cut` finds by `name`. */
const named = (name: string) => new PriorityPool({ connectionString: PG_URL, max: 4, application_name: name });

/** Ends every connection of the pool called `name`; answers how many there were. */
const cut = async (admin: Pool, name: string): Promise<number> =>
  (await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1`, [name])).rowCount ?? 0;

const until = async (check: () => boolean | Promise<boolean>): Promise<void> => {
  const end = Date.now() + PATIENCE_MS;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('condition never held');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

pgTest('a pool outlives the loss of its idle, held and querying connections', async () => {
  const ctx = pgTestContext();
  const pool = named(ctx.prefix);
  try {
    const [idle, held, querying] = [await pool.connect(), await pool.connect(), await pool.connect()];
    idle.release();
    const failed = assertRejects(() => querying.query('SELECT pg_sleep(60)'));
    await until(async () => (await ctx.pool.query(`SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND wait_event = 'PgSleep'`, [ctx.prefix])).rowCount === 1);

    assertEquals(await cut(ctx.pool, ctx.prefix), 3);
    await failed;
    await assertRejects(() => held.query('SELECT 1'));
    held.release();
    querying.release();
    // A query sent before the pool has heard of the idle one's end could still be given it.
    await until(() => pool.totalCount === 0);

    assertEquals((await pool.query('SELECT 1 AS n')).rows[0].n, 1);
    assertEquals(pool.poolStats().interactiveInside, 0);
  } finally {
    await pool.end();
    await ctx.teardown();
  }
});

pgTest('a listener whose connection is lost listens again by itself, on one connection', async () => {
  const ctx = pgTestContext();
  const pool = named(ctx.prefix);
  const heard: string[] = [];
  let opened = 0;
  let lost = 0;
  const listener = new PgListener({
    pool,
    channels: [`${ctx.prefix}_a`, `${ctx.prefix}_b`],
    onNotification: (channel, payload) => heard.push(`${channel.slice(-1)}:${payload}`),
    onOpen: () => opened++,
    onLost: () => lost++,
  });
  try {
    await listener.ready();
    for (const round of [1, 2]) {
      assertEquals(await cut(ctx.pool, ctx.prefix), 1);
      await until(() => opened === round + 1);
      assertEquals(lost, round);
    }
    await ctx.pool.query(`SELECT pg_notify($1, 'x'), pg_notify($2, 'y')`, [`${ctx.prefix}_a`, `${ctx.prefix}_b`]);
    await until(() => heard.length === 2);
    assertEquals(heard, ['a:x', 'b:y']);
    assertEquals(pool.totalCount, 1);

    listener.close();
    await until(() => pool.totalCount === 0);
    await assertRejects(() => listener.ready(), Error, 'listener closed');
  } finally {
    listener.close();
    await pool.end();
    await ctx.teardown();
  }
});

/** Waits until the pool called `name` has a connection that is done with its LISTEN. */
const listening = (admin: Pool, name: string) =>
  until(async () => (await admin.query(`SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND state = 'idle' AND query LIKE 'LISTEN %'`, [name])).rowCount === 1);

/** Cuts the pools' connections over and over for `ms`. */
const storm = async (admin: Pool, names: string[], ms: number): Promise<void> => {
  for (const end = Date.now() + ms; Date.now() < end;) {
    for (const name of names) await cut(admin, name);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

pgTest('blocked reads of a track and a log wait an outage out, and get what came in it', async () => {
  const ctx = pgTestContext();
  const names = [`${ctx.prefix}_w`, `${ctx.prefix}_l`];
  const [pool, listenPool] = names.map(named);
  const router = new RouterManager();
  await router.init();
  router.release();
  const tracks = new TrackRegistry({ name: ctx.prefix, pool, listenPool, router });
  const logs = new PgLogRegistry({ name: ctx.prefix, pool, listenPool: ctx.pool, router });
  // Writes over connections nobody cuts.
  const writer = new TrackRegistry({ name: ctx.prefix, pool: ctx.pool, router });
  const abort = new AbortController();
  const patience = setTimeout(() => abort.abort(), PATIENCE_MS);
  try {
    await tracks.init();
    await tracks.touch('followed', {});
    await logs.init();
    await logs.touch('followed', {});
    const track = (await tracks.open('followed', {}, 'r')).read(1, abort.signal);
    const log = (await logs.open('followed', {}, 'r')).read(1, abort.signal);
    let ended = 0;
    for (const read of [track, log]) read.then(() => ended++, () => ended++);
    await listening(ctx.pool, names[1]);

    // Longer than the wait before listening again, so that reads are tried while it goes on.
    await storm(ctx.pool, names, 2_500);
    assertEquals(ended, 0);

    const points = await writer.open('followed', {}, 'r+');
    await points.write(new TextEncoder().encode('{"ts":"2026-01-01T00:00:00Z","lat":59.1,"lng":18.1}\n'));
    await points.close();
    assertEquals(JSON.parse(new TextDecoder().decode(await track)).lat, 59.1);

    const entries = await logs.open('followed', {}, 'r+');
    await until(() => entries.write(new TextEncoder().encode('"heard"\n')).then(() => true, () => false));
    await entries.close();
    assertStringIncludes(new TextDecoder().decode(await log), 'heard');
  } finally {
    clearTimeout(patience);
    abort.abort();
    for (const registry of [tracks, logs, writer]) await registry.dispose();
    await router.dispose();
    await pool.end();
    await listenPool.end();
    await ctx.teardown();
  }
});

Deno.test('a step is tried again through an outage, and not after any other error', async () => {
  let tries = 0;
  const away = () => ++tries < 3 ? Promise.reject(new Error('Connection terminated unexpectedly')) : Promise.resolve('written');
  assertEquals(await throughOutage(away, { retryMs: 1 }), 'written');
  assertEquals(tries, 3);
  await assertRejects(() => throughOutage(() => Promise.reject(new Error('handle closed')), { retryMs: 1 }), Error, 'handle closed');
});

Deno.test('an outage is given up once the signal is aborted, after one last try', async () => {
  const abort = new AbortController();
  let tries = 0;
  const away = () => {
    tries++;
    return Promise.reject(new Error('Connection terminated unexpectedly'));
  };
  const given = assertRejects(() => throughOutage(away, { retryMs: 600_000, signal: abort.signal }), Error, 'terminated');
  await until(() => tries === 1);
  abort.abort();
  await given;
  assertEquals(tries, 2);
});

Deno.test('an outage is told from an answer', () => {
  const coded = (code: string) => Object.assign(new Error('failed'), { code });
  for (const code of ['57P01', '57P03', '08006', '53300', 'ECONNREFUSED', 'EPIPE']) assert(isOutage(coded(code)), code);
  assert(isOutage(new Error('Connection terminated unexpectedly')));
  for (const code of ['23505', '42P01', '57014']) assertFalse(isOutage(coded(code)), code);
  assertFalse(isOutage(new Error('no log found: x')));
});
