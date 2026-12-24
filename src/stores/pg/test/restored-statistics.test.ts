/**
 * PG tier: a store over a database `pg_restore` made. The restore leaves the rows analyzed as they
 * were loaded and the indexes and statistics objects empty; the store fills them as it starts, so
 * originals in the order of `sha256` from a random value (how a label's training samples pictures)
 * come off the index again. Gated by EIN_TEST_PG.
 */

import { assert, assertEquals } from '@std/assert';
import type { Pool } from 'pg';
import { ADMIN_ACCESS } from '../../../lib/access/mod.ts';
import { withoutHidden } from '../../../lib/auth/hidden.ts';
import { NOT_DERIVED } from '../../../lib/kinds/mod.ts';
import { RouterManager } from '../../../managers/router/mod.ts';
import { MemoryFileRegistry } from '../../../registries/file/mod.ts';
import { pgTest, pgTestContext } from '../../../testing/gates.ts';
import { LocalNodeVFS } from '../../../vfs/mod.ts';
import { PgStore } from '../index.ts';
import { buildQuerySql } from '../query.ts';

const createPgVfs = async (pool: Pool, name: string) => {
  const routerManager = new RouterManager();
  await routerManager.init();
  routerManager.release();
  const vfs = new LocalNodeVFS(new PgStore({ pgPool: pool, name }), routerManager, { file: new MemoryFileRegistry() });
  await vfs.initialize();
  return {
    vfs,
    dispose: async () => {
      await vfs.dispose();
      await routerManager.dispose();
    },
  };
};

const DIRS = 80;
const PER_DIR = 100;

pgTest('a restored database gets its statistics as the store starts', async (t) => {
  const ctx = pgTestContext();
  const nodesTable = `${ctx.prefix}_nodes`;
  const attrsTable = `${nodesTable}_attr`;
  const emptyStatistics = async (): Promise<number> =>
    (await ctx.pool.query(`SELECT 1 FROM pg_stats_ext_exprs WHERE tablename = ANY($1) AND null_frac IS NULL`, [[nodesTable, attrsTable]])).rows.length;
  const plan = async (): Promise<string> => {
    const sql = buildQuerySql(
      {
        types: ['file'],
        where: [NOT_DERIVED],
        reader: withoutHidden(ADMIN_ACCESS),
        orderBy: { ref: 'sha256', dir: 'asc' },
        after: { value: '7a3b', id: '' },
        limit: 4,
      },
      nodesTable,
      attrsTable,
      undefined,
      undefined,
      (await ctx.pool.query<{ id: number }>(`SELECT id FROM ${nodesTable}_reach`)).rows.map((row) => row.id),
    );
    return (await ctx.pool.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${sql.text}`, sql.values)).rows.map((row) => row['QUERY PLAN']).join('\n');
  };

  try {
    await t.step('seed originals and four renditions of each', async () => {
      const { vfs, dispose } = await createPgVfs(ctx.pool, ctx.prefix);
      try {
        for (let d = 0; d < DIRS; d++) {
          await vfs.createTree(ADMIN_ACCESS, '/', [{
            type: 'directory',
            name: `d${d}`,
            children: Array.from({ length: PER_DIR }, (_, k) => {
              const i = d * PER_DIR + k;
              const sha256 = (Math.imul(i + 1, 2654435761) >>> 0).toString(16).padStart(8, '0').repeat(8);
              return { type: 'file', name: `f${k}.jpg`, attrs: { mimetype: 'image/jpeg', size: 1, sha256, ...(k % 5 === 0 ? {} : { sourceId: `s${i}` }) } };
            }),
          }]);
        }
      } finally {
        await dispose();
      }
    });

    await t.step('as restored: the rows analyzed, then the statistics objects and the index made', async () => {
      const objects = (await ctx.pool.query<{ name: string; def: string }>(
        `SELECT stxname AS name, pg_get_statisticsobjdef(oid) AS def FROM pg_statistic_ext WHERE stxrelid = ANY($1::regclass[])`,
        [[nodesTable, attrsTable]],
      )).rows;
      assert(objects.length > 0);
      for (const { name } of objects) await ctx.pool.query(`DROP STATISTICS "${name}"`);
      const [{ def: index }] = (await ctx.pool.query<{ def: string }>(`SELECT pg_get_indexdef($1::regclass) AS def`, [`${attrsTable}_sha256_idx`])).rows;
      await ctx.pool.query(`DROP INDEX ${attrsTable}_sha256_idx`);
      await ctx.pool.query(`ANALYZE ${attrsTable}`);
      await ctx.pool.query(`ANALYZE ${nodesTable}`);
      await ctx.pool.query(index);
      for (const { def } of objects) await ctx.pool.query(def);
      assertEquals(await emptyStatistics(), objects.length);
      const restored = await plan();
      assert(restored.includes('Sort'), `the plan a restore leaves is the slow one:\n${restored}`);
    });

    await t.step('the next start fills them, and the sample reads the index on sha256', async () => {
      const { dispose } = await createPgVfs(ctx.pool, ctx.prefix);
      await dispose();
      assertEquals(await emptyStatistics(), 0);
      const filled = await plan();
      assert(filled.includes(`using ${attrsTable}_sha256_idx`), filled);
      assert(!filled.includes('Sort'), filled);
    });

    await t.step('a start that finds them filled analyzes nothing', async () => {
      const analyzed = async () => {
        await ctx.pool.query(`SELECT pg_stat_force_next_flush()`);
        return (await ctx.pool.query<{ n: string }>(`SELECT sum(analyze_count) AS n FROM pg_stat_user_tables WHERE relname = ANY($1)`, [[nodesTable, attrsTable]])).rows[0].n;
      };
      const before = await analyzed();
      const { dispose } = await createPgVfs(ctx.pool, ctx.prefix);
      await dispose();
      assertEquals(await analyzed(), before);
    });
  } finally {
    await ctx.teardown();
  }
});
