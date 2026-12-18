/**
 * `search --facets` counted in the store: total, kinds, capture days and labels of a subtree's
 * timeline, the whole of it or one kind of it, the same in both stores.
 */

import { assertEquals } from '@std/assert';
import type { SearchFacetsResponse } from '../../api/search.ts';
import { ADMIN_ACCESS } from '../../access/mod.ts';
import { PG_URL, pgTestContext } from '../../../testing/gates.ts';
import { captureTime, createTestContext, testCommands } from '../../../testing/mod.ts';
import type { SystemTestOptions } from '../../../testing/system-test-harness.ts';

const scenario = (options: SystemTestOptions) => async (t: Deno.TestContext) => {
  const testCtx = createTestContext({ boot: true, ...options });
  const { vfs } = await testCtx.setup();
  const client = await testCtx.server.createShellClient();
  const cmd = testCommands(client);

  const mkmedia = async (path: string, attrs: Record<string, unknown>) => {
    await cmd.shouldSucceed(`echo x > ${path}`);
    await vfs.update(ADMIN_ACCESS, path, { attrs });
  };

  try {
    await cmd.shouldSucceed('mkdir -p /pics');
    await mkmedia('/pics/a.jpg', { mimetype: 'image/jpeg', ...captureTime('2011-07-02T10:00:00'), labels: ['sea'] });
    await mkmedia('/pics/b.jpg', { mimetype: 'image/jpeg', ...captureTime('2011-07-02T18:00:00'), labels: ['sea', 'sea'] });
    await mkmedia('/pics/c.mp4', { mimetype: 'video/mp4', ...captureTime('2014-01-05T12:00:00'), labels: ['boat'] });

    await t.step('the whole timeline: every kind, day and label', async () => {
      const facets = await client.execJson<SearchFacetsResponse>('search --within /pics --facets');
      assertEquals(facets.total, 3);
      assertEquals(facets.kinds, [{ kind: 'photo', count: 2 }, { kind: 'video', count: 1 }]);
      assertEquals(facets.days, [{ key: '2011-07-02', count: 2 }, { key: '2014-01-05', count: 1 }]);
      assertEquals(facets.years, [{ year: 2011, count: 2 }, { year: 2014, count: 1 }]);
      assertEquals(facets.labels, [{ label: 'sea', count: 2 }, { label: 'boat', count: 1 }]);
      assertEquals(facets.truncated, false);
    });

    await t.step('one kind: only what it holds', async () => {
      const facets = await client.execJson<SearchFacetsResponse>('search --within /pics --kind photo --facets');
      assertEquals(facets.total, 2);
      assertEquals(facets.kinds, [{ kind: 'photo', count: 2 }]);
      assertEquals(facets.days, [{ key: '2011-07-02', count: 2 }]);
      assertEquals(facets.labels, [{ label: 'sea', count: 2 }]);
    });

    await t.step('a kept answer follows a re-dated, an added and a removed picture', async () => {
      const ask = () => client.execJson<SearchFacetsResponse>('search --within /pics --facets');
      await ask();
      await vfs.update(ADMIN_ACCESS, '/pics/b.jpg', { attrs: captureTime('2012-03-04T10:00:00') });
      assertEquals((await ask()).days, [{ key: '2011-07-02', count: 1 }, { key: '2012-03-04', count: 1 }, { key: '2014-01-05', count: 1 }]);

      await mkmedia('/pics/d.jpg', { mimetype: 'image/jpeg', ...captureTime('2014-01-05T13:00:00') });
      assertEquals((await ask()).total, 4);

      await cmd.shouldSucceed('rm /pics/d.jpg');
      const facets = await ask();
      assertEquals(facets.total, 3);
      assertEquals(facets.years, [{ year: 2011, count: 1 }, { year: 2012, count: 1 }, { year: 2014, count: 1 }]);
    });
  } finally {
    client.close();
    await testCtx.teardown();
  }
};

Deno.test({ name: 'search --facets: memory store', sanitizeResources: false, sanitizeOps: false }, scenario({}));

Deno.test({ name: 'search --facets: PostgreSQL', ignore: !PG_URL, sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const pg = pgTestContext();
  try {
    await scenario({ pg: { pool: pg.pool, prefix: pg.prefix } })(t);
  } finally {
    await pg.teardown();
  }
});
