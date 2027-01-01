/**
 * `tier-rename`, and what an earlier release stored with the tier's name of then: it reads as the
 * tier's name now, in a node and in a count by tier, an update may still give it, and the command
 * puts the name of now in its place without the node counting as changed. Gated by EIN_TEST_PG.
 */

import { assertEquals, assertRejects } from '@std/assert';
import { ADMIN_ACCESS, GUEST_ACCESS } from '../../../../../lib/access/mod.ts';
import type { TierRename } from '../../../../../lib/api/mod.ts';
import { RouterManager } from '../../../../router/mod.ts';
import type { FileTier } from '../../../../../registries/file/tier.ts';
import { InMemoryStore } from '../../../../../stores/memory/index.ts';
import { pgTest, pgTestContext } from '../../../../../testing/gates.ts';
import { createTestContext, testCommands } from '../../../../../testing/mod.ts';
import { LocalNodeVFS, NodeAccessDeniedError, NodeTierImmutableError } from '../../../../../vfs/mod.ts';

pgTest('a tier stored under the name it had reads as the one it has, and tier-rename stores that', async (t) => {
  const pg = pgTestContext();
  const testCtx = createTestContext({ pg: { pool: pg.pool, prefix: pg.prefix } });
  const { vfs } = await testCtx.setup();
  const client = await testCtx.server.createShellClient();
  const cmd = testCommands(client);
  const nodes = `${pg.prefix}_nodes`;
  const rename = (flags = '') => client.execJson<TierRename>(`tier-rename ${flags}`);
  const stored = async () =>
    (await pg.pool.query(`SELECT tier, count(*)::int AS count FROM ${nodes} WHERE tier IS NOT NULL AND type = 'file' GROUP BY tier ORDER BY tier`)).rows;
  const get = async (path: string) => (await vfs.get(ADMIN_ACCESS, path)).props;
  const byTier = async () =>
    (await vfs.aggregate(ADMIN_ACCESS, { types: ['file'], within: '/old', group: [{ column: 'tier' }] })).map(({ key, count }) => [key[0], count]).toSorted();

  /** More than are renamed in one transaction. */
  const FILES = 200;
  /** Puts the safe tier's old name on every file of it, as an earlier release left them. */
  const makeOld = () => pg.pool.query(`UPDATE ${nodes} SET tier = 'disk' WHERE tier = 'safe'`);

  try {
    await cmd.shouldSucceed('mkdir -p /old');
    await vfs.createTree(ADMIN_ACCESS, '/', [{
      type: 'directory',
      name: 'many',
      props: { mode: 0o755 },
      children: Array.from({ length: FILES }, (_, i) => ({ type: 'file' as const, name: `${i}.jpg`, props: { tier: 'safe' as const }, attrs: { size: 0 } })),
    }]);
    for (const tier of ['safe', 'volatile', 'db']) await cmd.shouldSucceed(`mknode -t file /old/${tier} --tier ${tier}`);
    await cmd.shouldSucceed('mknode -t file /old/none');
    await makeOld();
    const others = (await stored()).filter(({ tier }) => tier !== 'disk');

    await t.step('the old name reads as the new one', async () => {
      assertEquals([(await get('/old/safe')).tier, (await get('/old/volatile')).tier, (await get('/old/none')).tier], ['safe', 'volatile', undefined]);
      assertEquals(await byTier(), [['db', 1], ['safe', 2], ['volatile', 1]]);
    });

    await t.step('an update may give either name, and no other tier', async () => {
      for (const tier of ['safe', 'disk'] as FileTier[]) await vfs.update(ADMIN_ACCESS, '/old/safe', { props: { tier, mode: 0o600 } });
      await assertRejects(() => vfs.update(ADMIN_ACCESS, '/old/safe', { props: { tier: 'db' } }), NodeTierImmutableError);
      await makeOld();
    });

    await t.step('without --apply they are only counted', async () => {
      assertEquals(await rename(), { renamed: FILES + 1, complete: true });
      assertEquals((await stored()).find(({ tier }) => tier === 'disk')?.count, FILES + 1);
    });

    await t.step('--apply stores the name of now, and no node counts as changed', async () => {
      const before = await get('/old/safe');
      assertEquals(await rename('--apply'), { renamed: FILES + 1, complete: true });
      assertEquals((await stored()).filter(({ tier }) => tier !== 'safe'), others);
      assertEquals((await stored()).find(({ tier }) => tier === 'safe')?.count, FILES + 1);
      assertEquals(await get('/old/safe'), before);
      assertEquals(await rename('--apply'), { renamed: 0, complete: true });
    });

    await t.step("it reaches a mount, but for a read-only one, and is an administrator's", async () => {
      const routerManager = new RouterManager();
      await routerManager.init();
      const count = async (options: { readonly?: boolean }) => {
        const root = new LocalNodeVFS(new InMemoryStore({}), routerManager, {});
        await root.initialize();
        await root.mount(ADMIN_ACCESS, '/', vfs, options);
        let renamed = 0;
        for await (const some of root.renameTiers(ADMIN_ACCESS)) renamed += some;
        return renamed;
      };
      await makeOld();
      assertEquals([await count({ readonly: true }), await count({})], [0, FILES + 1]);
      await assertRejects(async () => {
        for await (const _ of vfs.renameTiers(GUEST_ACCESS));
      }, NodeAccessDeniedError);
      await routerManager.dispose();
    });
  } finally {
    client.close();
    await testCtx.teardown();
    await pg.teardown();
  }
});
