/**
 * PG tier: a store that starts on tables whose statistics objects are empty, as a dump loads them,
 * fills them, and the labels in use are then counted off the index partial on `labels`, for an
 * administrator and for a reader. Gated by EIN_TEST_PG.
 */

import { assert, assertEquals } from '@std/assert';
import type { Pool } from 'pg';
import { type Access, ADMIN_ACCESS } from '../../../lib/access/mod.ts';
import { RouterManager } from '../../../managers/router/mod.ts';
import { MemoryFileRegistry } from '../../../registries/file/mod.ts';
import { pgTest, pgTestContext } from '../../../testing/gates.ts';
import { LocalNodeVFS, type NodeAggregateQuery } from '../../../vfs/mod.ts';
import { PgStore } from '../index.ts';
import { buildAggregateSql } from '../query.ts';

const DIRS = 40;
const PER_DIR = 50;

async function createPgVfs(pool: Pool, name: string) {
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
}

pgTest('a store fills the statistics a loaded dump leaves empty', async (t) => {
  const ctx = pgTestContext();
  const nodesTable = `${ctx.prefix}_nodes`;
  const attrsTable = `${nodesTable}_attr`;

  /** The statistics objects on the attrs, and how many of them hold any. */
  const statistics = async () => {
    const { rows } = await ctx.pool.query<{ name: string; definition: string; filled: boolean }>(
      `SELECT s.stxname AS name, pg_get_statisticsobjdef(s.oid) AS definition,
         EXISTS (SELECT 1 FROM pg_stats_ext f WHERE f.statistics_name = s.stxname) AS filled
       FROM pg_statistic_ext s WHERE s.stxrelid = $1::regclass ORDER BY 1`,
      [attrsTable],
    );
    return rows;
  };
  /** The transactions that wrote the statistics: another ANALYZE writes them anew. */
  const writtenBy = async () => {
    const { rows } = await ctx.pool.query<{ xmin: string }>(
      `SELECT d.xmin::text AS xmin FROM pg_statistic_ext_data d JOIN pg_statistic_ext s ON s.oid = d.stxoid WHERE s.stxrelid = $1::regclass ORDER BY s.stxname`,
      [attrsTable],
    );
    return rows.map((row) => row.xmin);
  };

  try {
    await t.step('seed a library in which two files carry labels', async () => {
      const { vfs, dispose } = await createPgVfs(ctx.pool, ctx.prefix);
      try {
        // Autovacuum would analyze the tables in its own time, and fill what the test empties.
        for (const table of [nodesTable, attrsTable]) await ctx.pool.query(`ALTER TABLE ${table} SET (autovacuum_enabled = false)`);
        await vfs.create(ADMIN_ACCESS, 'directory', '/', 'library', { props: { mode: 0o755 } });
        for (let d = 0; d < DIRS; d++) {
          await vfs.createTree(ADMIN_ACCESS, '/library', [{
            type: 'directory',
            name: `d${d}`,
            props: { mode: 0o755 },
            children: Array.from({ length: PER_DIR }, (_, k) => ({ type: 'file', name: `f${k}.jpg`, attrs: { mimetype: 'image/jpeg' } })),
          }]);
        }
        await vfs.update(ADMIN_ACCESS, '/library/d1/f1.jpg', { attrs: { labels: ['sea', 'boat'] } });
        await vfs.update(ADMIN_ACCESS, '/library/d2/f2.jpg', { attrs: { labels: ['sea'] } });
        await ctx.pool.query(`ANALYZE ${nodesTable}`);
      } finally {
        await dispose();
      }
    });

    await t.step('the statistics objects are made again, empty', async () => {
      const made = await statistics();
      assert(made.length > 0);
      for (const { name, definition } of made) {
        await ctx.pool.query(`DROP STATISTICS ${name}`);
        await ctx.pool.query(definition);
      }
      assertEquals((await statistics()).filter((s) => s.filled), []);
    });

    await t.step('a start fills every one of them, and the next leaves them', async () => {
      await (await createPgVfs(ctx.pool, ctx.prefix)).dispose();
      assertEquals((await statistics()).filter((s) => !s.filled), []);
      const written = await writtenBy();
      await (await createPgVfs(ctx.pool, ctx.prefix)).dispose();
      assertEquals(await writtenBy(), written);
    });

    await t.step('the labels in use are counted off their index', async () => {
      const { vfs, dispose } = await createPgVfs(ctx.pool, ctx.prefix);
      try {
        const query: NodeAggregateQuery = { where: [{ ref: 'labels', op: 'exists' }], group: [{ ref: 'labels', each: true }] };
        const reader: Access = { uid: 1000, gid: 1000, gids: [1000] };
        for (const asked of [query, { ...query, reader }]) {
          const sql = buildAggregateSql(asked, nodesTable, attrsTable, `${nodesTable}_lnk`, [1]);
          const { rows } = await ctx.pool.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${sql.text}`, sql.values);
          const plan = rows.map((r) => r['QUERY PLAN']).join('\n');
          assert(plan.includes(`${attrsTable}_labels_time_idx`) && !plan.includes('Seq Scan'), `${asked === query ? 'administrator' : 'reader'}:\n${plan}`);
        }
        const buckets = await vfs.aggregate(ADMIN_ACCESS, query);
        assertEquals(buckets.map(({ key, count }) => [key[0], count]), [['boat', 1], ['sea', 2]]);
      } finally {
        await dispose();
      }
    });
  } finally {
    await ctx.teardown();
  }
});
