/** What a node keeps from whoever is not signed in; see `visitor-attrs-cases.ts`. The memory store. */

import { createTestVfs } from '../../testing/test-vfs.ts';
import { visitorAttrsCases } from './visitor-attrs-cases.ts';

for (const rootMount of [false, true]) {
  Deno.test(`VFS keeps a node's attributes from visitors${rootMount ? ', through a mount' : ''}`, async (t) => {
    const ctx = await createTestVfs({ rootMount });
    try {
      await visitorAttrsCases(ctx.vfs, (name, fn) => t.step(name, fn));
    } finally {
      await ctx.dispose();
    }
  });
}
