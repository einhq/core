/**
 * PG tier: a page of a query in id order starts both the attrs and the nodes at the cursor, so a walk
 * over many pages reads each node once, also where the two are merged. Gated by EIN_TEST_PG.
 */

import { assert, assertEquals } from '@std/assert';
import { pgTest, pgTestContext } from '../../../testing/gates.ts';
import { PgStore } from '../index.ts';
import { buildQuerySql } from '../query.ts';

pgTest('a page in id order starts at the cursor on both sides of the join', async () => {
  const ctx = pgTestContext();
  try {
    const store = new PgStore({ pgPool: ctx.pool, name: ctx.prefix });
    await store.initialize();
    const nodes = `${ctx.prefix}_nodes`;
    const id = '01K00000000000000000000000';
    const { text, values } = buildQuerySql({ types: ['file'], where: [{ ref: 'sourceId', op: 'exists' }], after: { value: null, id }, limit: 10 }, nodes, `${nodes}_attr`);
    const client = await ctx.pool.connect();
    try {
      await client.query('BEGIN');
      for (const other of ['nestloop', 'hashjoin', 'seqscan', 'bitmapscan']) await client.query(`SET LOCAL enable_${other} = off`);
      const plan = (await client.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${text}`, values)).rows.map((row) => row['QUERY PLAN']).join('\n');
      assert(plan.includes('Merge Join'), plan);
      const bounds = [...plan.matchAll(/Index Cond: \(\((?:node_)?id\)::text > '([0-9A-Z]+)'/g)].map((match) => match[1]);
      assertEquals(bounds, [id, id], plan);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    await store.dispose();
  } finally {
    await ctx.teardown();
  }
});
