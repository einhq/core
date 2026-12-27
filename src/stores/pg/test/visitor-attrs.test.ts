/**
 * PG tier: what a node keeps from whoever is not signed in (`src/vfs/test/visitor-attrs-cases.ts`), through the
 * store's own queries and partial attr reads. Gated by EIN_TEST_PG.
 */

import { RouterManager } from '../../../managers/router/mod.ts';
import { MemoryFileRegistry } from '../../../registries/file/mod.ts';
import { pgTest, pgTestContext } from '../../../testing/gates.ts';
import { LocalNodeVFS } from '../../../vfs/mod.ts';
import { visitorAttrsCases } from '../../../vfs/test/visitor-attrs-cases.ts';
import { PgStore } from '../index.ts';

pgTest("PgStore keeps a node's attributes from visitors", async (t) => {
  const ctx = pgTestContext();
  const routerManager = new RouterManager();
  await routerManager.init();
  routerManager.release();
  const vfs = new LocalNodeVFS(new PgStore({ pgPool: ctx.pool, name: ctx.prefix }), routerManager, { file: new MemoryFileRegistry() });
  await vfs.initialize();

  try {
    await visitorAttrsCases(vfs, (name, fn) => t.step(name, fn));
  } finally {
    await vfs.dispose();
    await routerManager.dispose();
    await ctx.teardown();
  }
});
