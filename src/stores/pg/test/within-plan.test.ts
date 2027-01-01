/**
 * PG tier: what a query within a folder in id order reads when few or none of the folder's files
 * meet its conditions. Neither a small folder, whose members are read at once, nor one above
 * `scopeThreshold` may cost a walk of the store: the pages of the tables each statement reads are
 * counted. A folder that is much of the store still fills its pages by walking it, and matches an
 * index finds are read from that. Gated by EIN_TEST_PG.
 */

import { assert, assertEquals } from '@std/assert';
import type { Pool, PoolClient } from 'pg';
import { ADMIN_ACCESS } from '../../../lib/access/mod.ts';
import { RouterManager } from '../../../managers/router/mod.ts';
import { MemoryFileRegistry } from '../../../registries/file/mod.ts';
import { pgTest, pgTestContext } from '../../../testing/gates.ts';
import { LocalNodeVFS, type NodeQuery } from '../../../vfs/mod.ts';
import { type PgQueryPlanOptions, PgStore } from '../index.ts';
import type { SqlQuery } from '../query.ts';

const LIBRARY_DIRS = 400;
const INBOX_DIRS = 5;
const PER_DIR = 100;
const INBOX_FILES = INBOX_DIRS * PER_DIR;
/** What finding one member and looking its rows up may cost: a few levels of an index each for its place, its node and its attrs. */
const PAGES_PER_MEMBER = 12;

/** The statements `run` sends to the store's tables through `pool`, as they were sent, but for those that only ask for a plan. */
async function statementsOf(pool: Pool, run: () => Promise<unknown>): Promise<SqlQuery[]> {
  const sent: SqlQuery[] = [];
  const connect = pool.connect.bind(pool) as () => Promise<PoolClient>;
  const own = pool.connect;
  pool.connect = (async () => {
    const client = await connect();
    return new Proxy(client, {
      get(target, key) {
        if (key === 'query') {
          return (text: string, values: unknown[] = []) => {
            if (!text.startsWith('EXPLAIN')) sent.push({ text, values });
            return target.query(text, values);
          };
        }
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }) as typeof pool.connect;
  try {
    await run();
  } finally {
    pool.connect = own;
  }
  return sent;
}

/** The pages of tables and indexes `statements` read, each run once more to count them. */
async function pagesRead(pool: Pool, statements: SqlQuery[]): Promise<{ pages: number; plans: string }> {
  let pages = 0;
  const plans: string[] = [];
  for (const { text, values } of statements) {
    const explained = await pool.query<{ 'QUERY PLAN': [{ Plan: Record<string, number> }] }>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`, values);
    const [{ Plan: plan }] = explained.rows[0]['QUERY PLAN'];
    pages += plan['Shared Hit Blocks'] + plan['Shared Read Blocks'];
    plans.push(JSON.stringify(plan, null, 1));
  }
  return { pages, plans: plans.join('\n') };
}

pgTest('a query within a folder in id order does not walk the store', async (t) => {
  const ctx = pgTestContext();
  const routerManager = new RouterManager();
  await routerManager.init();
  routerManager.release();
  const open = async (queryPlan?: Partial<PgQueryPlanOptions>) => {
    const vfs = new LocalNodeVFS(new PgStore({ pgPool: ctx.pool, name: ctx.prefix, queryPlan }), routerManager, { file: new MemoryFileRegistry() });
    await vfs.initialize();
    return vfs;
  };
  const small = await open();
  // Low enough that reading the whole store is dear beside reading the members of a folder that size.
  const large = await open({ scopeThreshold: INBOX_FILES / 5 });

  try {
    for (const name of ['library', 'inbox']) await small.create(ADMIN_ACCESS, 'directory', '/', name, { props: { mode: 0o755 } });
    // The inbox last, so that its ids are the store's last: a walk in id order passes all the rest.
    for (const [root, dirs] of [['/library', LIBRARY_DIRS], ['/inbox', INBOX_DIRS]] as const) {
      for (let d = 0; d < dirs; d++) {
        await small.createTree(ADMIN_ACCESS, root, [{
          type: 'directory',
          name: `d${d}`,
          props: { mode: 0o755 },
          children: Array.from(
            { length: PER_DIR },
            (_, k) => ({
              type: 'file',
              name: `f${k}.jpg`,
              attrs: { mimetype: 'image/jpeg', ...(k === 7 ? { waiting: 'yes' } : {}), ...(k === 7 && d === 3 ? { sha256: `${root}-rare` } : {}) },
            }),
          ),
        }]);
      }
    }
    for (const table of ['nodes', 'nodes_attr', 'nodes_lnk']) await ctx.pool.query(`ANALYZE ${ctx.prefix}_${table}`);
    const store = Number((await ctx.pool.query(`SELECT count(*) AS n FROM ${ctx.prefix}_nodes`)).rows[0].n);

    const none: NodeQuery = { within: '/inbox', types: ['file'], where: [{ ref: 'pendingVersions', op: 'eq', value: 'a.jpg' }], limit: 1 };
    const few: NodeQuery = { within: '/inbox', types: ['file'], where: [{ ref: 'waiting', op: 'eq', value: 'yes' }], limit: 60 };
    for (const [folder, vfs] of [['a small folder', small], ['a folder above the threshold', large]] as const) {
      for (const [what, query, found] of [['none', none, 0], ['few', few, INBOX_DIRS]] as const) {
        await t.step(`${folder}, ${what} of its files matching`, async () => {
          let rows = 0;
          const statements = await statementsOf(ctx.pool, async () => rows = (await vfs.query(ADMIN_ACCESS, query)).length);
          assertEquals(rows, found);
          const { pages, plans } = await pagesRead(ctx.pool, statements);
          assert(pages < PAGES_PER_MEMBER * INBOX_FILES, `${pages} pages for a folder of ${INBOX_FILES} files in a store of ${store}:\n${plans}`);
        });
      }
    }

    const walked = async (query: NodeQuery, found: number) => {
      let rows = 0;
      const statements = await statementsOf(ctx.pool, async () => rows = (await large.query(ADMIN_ACCESS, query)).length);
      assertEquals(rows, found);
      assert(!statements.some(({ text }) => text.includes('within_members AS')), statements.map(({ text }) => text).join('\n'));
    };
    await t.step('a folder that is much of the store fills a page from the walk', () => walked({ within: '/library', types: ['file'], limit: 60 }, 60));
    await t.step(
      'so it does when one file in a hundred matches',
      () => walked({ within: '/library', types: ['file'], where: [{ ref: 'waiting', op: 'eq', value: 'yes' }], limit: 8 }, 8),
    );
    await t.step(
      'the few matches an index finds are read from it, the folder not at all',
      () => walked({ within: '/library', types: ['file'], where: [{ ref: 'sha256', op: 'prefix', value: '/library-' }], limit: 60 }, 1),
    );
  } finally {
    await small.dispose();
    await large.dispose();
    await routerManager.dispose();
    await ctx.teardown();
  }
});
