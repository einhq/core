/** Fast tier: position grid conformance against InMemoryStore, alone and mounted at / under a router-only root. */

import { createTestVfs } from '../../../testing/test-vfs.ts';
import { runGridConformance } from '../../test/grid-conformance.ts';

for (const rootMount of [false, true]) {
  Deno.test(`InMemoryStore position grid conformance${rootMount ? ', mounted at /' : ''}`, async (t) => {
    await runGridConformance(t, async () => {
      const test = await createTestVfs({ rootMount });
      return { vfs: test.vfs, dispose: () => test.dispose() };
    });
  });
}
