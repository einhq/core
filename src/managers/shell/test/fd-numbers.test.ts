/**
 * A shell's descriptors are shared by all that runs in it at once: a number
 * the shell picks belongs to one of them until it is closed.
 */

import { assertEquals, assertRejects } from '@std/assert';
import { ExecContext } from '@ein/bash-executor';
import { createTestContext, SystemTestHarness } from '../../../testing/mod.ts';
import { Shell } from '../shell.ts';

const testCtx = createTestContext({ boot: true });

Deno.test({
  name: 'descriptor numbers of what runs at once',
  sanitizeResources: false,
  sanitizeOps: false,
}, async (t) => {
  await testCtx.setup();
  const client = await testCtx.server.createShellClient();

  try {
    await t.step('a file being opened keeps its number from the pipes opened meanwhile', async () => {
      await client.exec('echo text > /f');
      const lines = Array.from({ length: 40 }, (_, i) => i % 2 ? `{ read -u 3 x; echo "$x"; } 3< /f` : `echo "$(echo text)"`);
      const results = await Promise.all(lines.map((line) => client.execString(`${line} 2>&1`)));
      assertEquals(results.map((out) => out.trim()), lines.map(() => 'text'));
    });

    await t.step('a file that cannot be opened gives its number back', async () => {
      const harness = new SystemTestHarness({ boot: true, ssh: false });
      const { vfs, cem, bufferManager } = await harness.start();
      const { sessionPath } = await harness.createHttpSession();
      const shell = new Shell({ vfs, cem, bufferManager, sessionPath });
      await shell.open();
      try {
        const opening = shell.fdOpen(new ExecContext(), '/none', 'r');
        const meanwhile = await shell.pipeOpen();
        await assertRejects(() => opening);
        assertEquals([meanwhile, await shell.pipeOpen()].sort(), ['3', '4']);
      } finally {
        await shell.close();
        await harness.stop();
      }
    });
  } finally {
    client.close();
    await testCtx.teardown();
  }
});
