/**
 * PG tier: the audit trail lives in the write's own transaction and reads back filtered, its ULIDs
 * kept as uuids and its times read from them; a forward read (`after`) is a range of the primary
 * key and the latest records are read off its end, however many the trail holds, and compressed
 * chunks answer as the recent ones do. Gated by EIN_TEST_PG.
 */

import { assertEquals } from '@std/assert';
import { ulid } from '@std/ulid';
import { type Access, ADMIN_ACCESS } from '../../../lib/access/mod.ts';
import type { AuditQuery } from '../../../lib/api/audit.ts';
import { RouterManager } from '../../../managers/router/mod.ts';
import { MemoryFileRegistry } from '../../../registries/file/mod.ts';
import { pgTest, pgTestContext } from '../../../testing/gates.ts';
import { auditRecord, LocalNodeVFS } from '../../../vfs/mod.ts';
import { PgStore } from '../index.ts';
import { uuidToUlid } from '../ulid-uuid.ts';

const ANNA: Access = { uid: 1003, gid: 1003, gids: [1003], sid: 'session-anna' };

pgTest('PgStore audit trail', async (t) => {
  const ctx = pgTestContext();
  const routerManager = new RouterManager();
  await routerManager.init();
  routerManager.release();

  const store = new PgStore({ pgPool: ctx.pool, name: ctx.prefix });
  const vfs = new LocalNodeVFS(store, routerManager, { file: new MemoryFileRegistry() });
  await vfs.initialize();

  try {
    await vfs.create(ADMIN_ACCESS, 'directory', '/', 'my_album', { props: { mode: 0o777 } });
    await vfs.create(ADMIN_ACCESS, 'directory', '/', 'myXalbum', { props: { mode: 0o777 } });

    await t.step('round-trips a record with its session and values', async () => {
      const node = await vfs.create(ANNA, 'directory', '/my_album', 'trip', { attrs: { title: 'A sailboat', tags: ['sea'] } });
      await vfs.update(ANNA, '/my_album/trip', { attrs: { title: 'Two sailboats', tags: null } });

      const [update, create] = await vfs.audit(ADMIN_ACCESS, { nodeId: node.id });
      assertEquals(create.op, 'create');
      assertEquals(create.sid, 'session-anna');
      assertEquals(create.attrs, { title: { to: 'A sailboat' }, tags: { to: ['sea'] } });
      assertEquals(update.op, 'update');
      assertEquals(update.uid, ANNA.uid);
      assertEquals(update.attrs, { title: { from: 'A sailboat', to: 'Two sailboats' }, tags: { from: ['sea'] } });
      assertEquals(Math.abs(update.timestamp - Date.now()) < 60_000, true);
    });

    await t.step('matches a path prefix literally, move on either side', async () => {
      await vfs.create(ANNA, 'directory', '/myXalbum', 'other');
      await vfs.rename(ANNA, '/my_album', 'trip', '/myXalbum', 'trip');

      // `_` is a LIKE wildcard; unescaped, /my_album would also match /myXalbum.
      const under = await vfs.audit(ADMIN_ACCESS, { pathPrefix: '/my_album' });
      // The last is /my_album itself.
      assertEquals(under.map((r) => r.op), ['move', 'update', 'create', 'create']);
      assertEquals(under[0].fromPath, '/my_album/trip');
      assertEquals(under[0].path, '/myXalbum/trip');
    });

    await t.step('filters by session, and leaves out or keeps only pipeline runs', async () => {
      await vfs.create({ ...ADMIN_ACCESS, sid: 'pipeline:thumbnails/1' }, 'directory', '/myXalbum', 'derived');

      assertEquals((await vfs.audit(ADMIN_ACCESS, { sid: 'pipeline:thumbnails/1' })).map((r) => r.path), ['/myXalbum/derived']);
      assertEquals((await vfs.audit(ADMIN_ACCESS, { pipeline: true })).map((r) => r.path), ['/myXalbum/derived']);
      const people = await vfs.audit(ADMIN_ACCESS, { pipeline: false });
      assertEquals(people.some((r) => r.path === '/myXalbum/derived'), false);
      assertEquals(people.some((r) => r.sid === undefined) && people.some((r) => r.sid === 'session-anna'), true);
    });

    await t.step('filters by user, op and time', async () => {
      assertEquals((await vfs.audit(ADMIN_ACCESS, { uid: ANNA.uid, op: 'create' })).length, 2);
      assertEquals((await vfs.audit(ADMIN_ACCESS, { since: Date.now() + 60_000 })).length, 0);
      assertEquals((await vfs.audit(ADMIN_ACCESS, { limit: 2 })).length, 2);
    });

    await t.step('round-trips a cause, and finds a record by id and by cause', async () => {
      const [cause] = await vfs.audit(ADMIN_ACCESS, { pathPrefix: '/myXalbum/other' });
      const step: Access = { ...ADMIN_ACCESS, sid: 'pipeline:derive/n1', cause: cause.id };
      await vfs.create(step, 'directory', '/myXalbum/other', 'thumbnail');

      const [derived] = await vfs.audit(ADMIN_ACCESS, { cause: cause.id });
      assertEquals([derived.path, derived.sid, derived.cause], ['/myXalbum/other/thumbnail', 'pipeline:derive/n1', cause.id]);
      assertEquals((await vfs.audit(ADMIN_ACCESS, { id: cause.id })).map((r) => r.path), ['/myXalbum/other']);
    });

    await t.step('round-trips a decision, and finds its records, made by a clock a little behind it too', async () => {
      const decision = ulid(Date.now() + 60_000);
      await vfs.create({ ...ANNA, decision }, 'directory', '/myXalbum/other', 'decided');

      const [record, ...rest] = await vfs.audit(ADMIN_ACCESS, { decision });
      assertEquals([record.path, record.decision, rest], ['/myXalbum/other/decided', decision, []]);
      await vfs.unlink({ ...ANNA, decision }, '/myXalbum/other/decided', '/myXalbum/other');
      const [deleted] = await vfs.audit(ADMIN_ACCESS, { decision });
      assertEquals([deleted.op, deleted.props?.uid], ['delete', { from: ANNA.uid }]);
      // It had no access list, softlink or tier to say.
      assertEquals(Object.keys(deleted.props ?? {}).toSorted(), ['gid', 'mode', 'uid']);
    });

    await t.step('reads the writes to many nodes together, and none for an empty list', async () => {
      const paths = ['/my_album', '/myXalbum'];
      const nodeIds = await Promise.all(paths.map(async (path) => (await vfs.get(ADMIN_ACCESS, path)).id));
      assertEquals((await vfs.audit(ADMIN_ACCESS, { nodeIds })).map((r) => r.path), paths.toReversed());
      assertEquals(await vfs.audit(ADMIN_ACCESS, { nodeIds: [] }), []);
    });

    await t.step('a rolled-back transaction takes its records with it', async () => {
      const before = await vfs.audit(ADMIN_ACCESS, { limit: 1000 });
      const node = await vfs.get(ADMIN_ACCESS, '/myXalbum/other');

      const tx = await store.beginTransaction();
      await store.appendAudit([auditRecord(ANNA, { op: 'delete', node, path: '/myXalbum/other' })!], tx);
      await tx.rollback();

      assertEquals((await vfs.audit(ADMIN_ACCESS, { limit: 1000 })).length, before.length);
    });

    await t.step('a record keeps the time in its id, and a time range reads by id', async () => {
      const node = await vfs.get(ADMIN_ACCESS, '/myXalbum/other');
      const day = 86_400_000;
      const now = Date.now();
      const record = (at: number, path: string) => ({ ...auditRecord(ANNA, { op: 'create', node, path })!, id: ulid(at), timestamp: at });

      const tx = await store.beginTransaction();
      await store.appendAudit([record(now - 30 * day, '/old/anna'), record(now - day, '/recent/anna')], tx);
      await tx.commit();

      const [old] = await vfs.audit(ADMIN_ACCESS, { pathPrefix: '/old' });
      assertEquals(old.timestamp, now - 30 * day);
      const within = async (since: number, until: number) => (await vfs.audit(ADMIN_ACCESS, { since, until })).map((r) => r.path);
      assertEquals(await within(now - 31 * day, now - 29 * day), ['/old/anna']);
      assertEquals(await within(now - 30 * day, now - 30 * day + 1), ['/old/anna']);
      assertEquals(await within(now - 30 * day + 1, now - 2 * day), []);
      assertEquals((await within(now - 14 * day, now + 1)).includes('/recent/anna'), true);
    });
  } finally {
    await vfs.dispose();
    await routerManager.dispose();
  }
});

/**
 * A ULID as SQL makes one for a test trail, as a `uuid`: `ms` in its first 48 bits and `n` in the
 * rest. `idOf` is the same id as `vfs.audit` answers it.
 */
const idSql = (ms: string, n: string) => `(lpad(to_hex(${ms}), 12, '0') || lpad(to_hex(${n}), 20, '0'))::uuid`;
const idOf = (ms: number, n: number) => uuidToUlid(ms.toString(16).padStart(12, '0') + n.toString(16).padStart(20, '0'));

/** Every plan node of an `EXPLAIN (FORMAT JSON)` answer, depth first. */
const planNodes = (plan: Record<string, unknown>): Record<string, unknown>[] => [
  plan,
  ...((plan.Plans as Record<string, unknown>[] | undefined) ?? []).flatMap(planNodes),
];

pgTest('PgStore audit trail reads in the order of its primary key over a million records', async (t) => {
  const ctx = pgTestContext();
  const routerManager = new RouterManager();
  await routerManager.init();
  routerManager.release();

  const store = new PgStore({ pgPool: ctx.pool, name: ctx.prefix });
  const vfs = new LocalNodeVFS(store, routerManager, { file: new MemoryFileRegistry() });
  const table = `${ctx.prefix}_nodes_audit`;
  try {
    await vfs.initialize();
    // Compressing is this test's to do, not the policy's, which would change the plans under it.
    await ctx.pool.query(
      `SELECT alter_job(job_id, scheduled => false) FROM timescaledb_information.jobs WHERE hypertable_name = $1`,
      [table],
    );
    // A million writes a second apart over 50 homes and 7 categories each, ids in time order, all
    // within the recent days. Loaded without the trail's other indexes, which a second store's start
    // then makes again, taking the tables for ones from before versions were recorded.
    for (const index of ['uid_idx', 'node_idx', 'path_idx', 'cause_idx']) await ctx.pool.query(`DROP INDEX ${table}_${index}`);
    await ctx.pool.query(`DELETE FROM ${ctx.prefix}_schema WHERE part = 'nodes'`);
    // The last is now, or the end of the chunk before when the newest is less than a day old: the few
    // records of a chunk just begun are sorted rather than read by its index.
    const now = Math.floor(Date.now() / 1000);
    const intoChunk = now % (7 * 86_400);
    const start = (intoChunk < 86_400 ? now - intoChunk - 1 : now) - 1_000_000;
    await ctx.pool.query(`
      INSERT INTO ${table} (id, uid, op, node_id, node_type, path)
      SELECT ${idSql(`(${start}::bigint + g) * 1000`, 'g')}, 1000 + g % 50, 'update', ${idSql('0', 'g')},
             (ARRAY['file', 'position', 'media-region', 'softlink', 'exif'])[1 + (g / 7) % 5],
             '/home/u' || (g % 50) || '/staging/files/c' || (g % 7) || '/batch/f' || g || '.jpg'
      FROM generate_series(1, 1000000) AS g
    `);
    await new PgStore({ pgPool: ctx.pool, name: ctx.prefix }).initialize();
    await ctx.pool.query(`ANALYZE ${table}`);
    const query = { pathPrefix: '/home/u7/staging/files/c0', after: idOf((start + 999_000) * 1000, 999_000), nodeTypes: ['file', 'position'], limit: 5000 };
    const recent = { since: start * 1000, limit: 100 };
    const sqlOf = (q: AuditQuery) => (store as unknown as { auditQuerySql: (q: AuditQuery) => { text: string; values: unknown[] } }).auditQuerySql(q);

    const plan = async (q: AuditQuery, explain = 'FORMAT JSON') => {
      const { text, values } = sqlOf(q);
      const { rows } = await ctx.pool.query(`EXPLAIN (${explain}) ${text}`, explain.startsWith('GENERIC_PLAN') ? [] : values);
      return planNodes((rows[0]['QUERY PLAN'] as { Plan: Record<string, unknown> }[])[0].Plan);
    };
    const sorts = (nodes: Record<string, unknown>[]) => nodes.some((node) => /Sort|Seq Scan/.test(String(node['Node Type'])));
    const onPrimaryKey = (nodes: Record<string, unknown>[]) => {
      assertEquals(sorts(nodes), false);
      // A chunk's copy of the primary key is named after the table's.
      const scan = nodes.find((node) => String(node['Index Name'] ?? '').endsWith(`${table}_pkey`));
      assertEquals(/\bid\b > /.test(String(scan?.['Index Cond'] ?? '')), true);
    };

    await t.step('with its values known', async () => {
      onPrimaryKey(await plan(query));
    });

    await t.step('as a generic plan, as a prepared statement may be planned', async () => {
      onPrimaryKey(await plan(query, 'GENERIC_PLAN, FORMAT JSON'));
    });

    await t.step('the latest of the recent days, of all, of a user and below a path, without sorting', async () => {
      for (const narrowed of [{}, { uid: 1007 }, { pathPrefix: '/home/u7' }, { op: 'update' as const }]) {
        assertEquals([narrowed, sorts(await plan({ ...recent, ...narrowed }))], [narrowed, false]);
      }
      const latest = await vfs.audit(ADMIN_ACCESS, { ...recent, limit: 3 });
      assertEquals(latest.map((r) => r.nodeId), [1_000_000, 999_999, 999_998].map((n) => idOf(0, n)));
    });

    await t.step('the whole trail: sorted by a filter without an index, else not', async () => {
      const below = { pathPrefix: '/home/u7', limit: 100 };
      assertEquals([sorts(await plan(below)), sorts(await plan({ limit: 100 }))], [true, false]);
      assertEquals(await vfs.audit(ADMIN_ACCESS, below), await vfs.audit(ADMIN_ACCESS, { ...below, ...recent }));
    });

    await t.step('answers the records after the id, oldest first', async () => {
      const records = await vfs.audit(ADMIN_ACCESS, query);
      assertEquals(records.length > 0, true);
      assertEquals(records.every((r) => r.id > query.after && r.path.startsWith('/home/u7/staging/files/c0/') && ['file', 'position'].includes(r.nodeType)), true);
      assertEquals(records.map((r) => r.id), records.map((r) => r.id).toSorted());
    });

    await t.step('compressed, answers a node, many nodes, a forward read and a time range as before', async () => {
      const before = await vfs.audit(ADMIN_ACCESS, query);
      await ctx.pool.query(`SELECT compress_chunk(c) FROM show_chunks($1::regclass) c`, [table]);
      const { rows } = await ctx.pool.query(`SELECT count(*)::int AS n FROM timescaledb_information.chunks WHERE hypertable_name = $1 AND NOT is_compressed`, [table]);
      assertEquals(rows[0].n, 0);

      assertEquals(await vfs.audit(ADMIN_ACCESS, query), before);
      const nodeId = idOf(0, 424_242);
      assertEquals((await vfs.audit(ADMIN_ACCESS, { nodeId })).map((r) => [r.nodeId, r.timestamp]), [[nodeId, (start + 424_242) * 1000]]);
      const nodeIds = Array.from({ length: 500 }, (_, i) => idOf(0, (i + 1) * 1999));
      const together = await vfs.audit(ADMIN_ACCESS, { nodeIds, limit: 1000 });
      assertEquals(together.map((r) => r.nodeId), nodeIds.toReversed());
      const since = (start + 500_000) * 1000;
      const hour = await vfs.audit(ADMIN_ACCESS, { since, until: since + 3_600_000, limit: 5000 });
      assertEquals(hour.length, 3600);
    });
  } finally {
    await vfs.dispose();
    await routerManager.dispose();
    await ctx.teardown();
  }
});
