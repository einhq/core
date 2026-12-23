/**
 * PG tier: position grid conformance against PgStore and PostGIS, and the plan of a reader's grid.
 * Gated by EIN_TEST_PG.
 */

import { assertEquals } from '@std/assert';

import { RouterManager } from '../../../managers/router/mod.ts';
import { pgTest, pgTestContext } from '../../../testing/gates.ts';
import { createPgTestVfs } from '../../../testing/pg-vfs.ts';
import { PositionRegistry } from '../../../registries/position/mod.ts';
import { runGridConformance } from '../../test/grid-conformance.ts';
import { buildPositionGridSql } from '../query.ts';

pgTest('PgStore position grid conformance', async (t) => {
  await runGridConformance(t, async () => {
    const ctx = pgTestContext();
    const routerManager = new RouterManager();
    await routerManager.init();
    routerManager.release();
    const vfs = await createPgTestVfs(routerManager, { pool: ctx.pool, prefix: ctx.prefix });
    return {
      vfs,
      dispose: async () => {
        await vfs.dispose();
        await routerManager.dispose();
        await ctx.teardown();
      },
    };
  });
});

pgTest("a reader's grid tests its owners by hash, whatever number of rows the planner expects", async () => {
  const ctx = pgTestContext();
  const routerManager = new RouterManager();
  await routerManager.init();
  routerManager.release();
  const vfs = await createPgTestVfs(routerManager, { pool: ctx.pool, prefix: ctx.prefix });
  try {
    const positions = new PositionRegistry({ pool: ctx.pool, name: ctx.prefix });
    const nodes = `${ctx.prefix}_nodes`;
    const bounds = { north: 90, south: -90, east: 180, west: -180 };
    const sql = buildPositionGridSql(
      { bounds, cell: 5, notWithinIds: ['01ABCDEFGHJKMNPQRSTVWXYZ00'], reader: { uid: 5000, gid: 5000, gids: [5000] } },
      (bind) => positions.withinSql(bounds, undefined, bind),
      { nodes, hierarchy: `${nodes}_lnk`, attrs: `${nodes}_attr` },
      [1],
    );
    const { rows } = await ctx.pool.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${sql.text}`, sql.values);
    const tests = rows.map((row) => row['QUERY PLAN']).filter((line) => line.includes('Filter:') && line.includes('hashed SubPlan'));
    assertEquals(tests.length, 2, rows.map((row) => row['QUERY PLAN']).join('\n'));
  } finally {
    await vfs.dispose();
    await routerManager.dispose();
    await ctx.teardown();
  }
});
