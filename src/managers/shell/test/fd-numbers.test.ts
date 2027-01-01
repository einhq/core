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

    await t.step("the number exec names is the script's own", async () => {
      const lines = Array.from({ length: 40 }, (_, i) => i % 2 ? `exec 5< /f; read -u 5 x; echo "$x"; exec 5<&-` : `echo "$(echo text)"`);
      const results = await Promise.all(lines.map((line) => client.execString(`${line} 2>&1`)));
      assertEquals(results.map((out) => out.trim()), lines.map(() => 'text'));
    });

    await t.step('a file exec opens in a script is closed when the script ends', async () => {
      const harness = new SystemTestHarness({ boot: true, ssh: false });
      const { vfs, cem, bufferManager } = await harness.start();
      const { sessionPath } = await harness.createHttpSession();
      const shell = new Shell({ vfs, cem, bufferManager, sessionPath });
      await shell.open();
      await shell.login('admin', 'admin');
      try {
        const lines = [
          'echo > /g; exec 5> /g; echo one >&5',
          `bash -c 'exec 5>> /g; echo two >&5'`,
          `find /g -exec eval 'exec 5>> /g; echo three >&5' ';'`,
          '{ exec 5>> /g; echo four >&5; } & wait',
        ];
        for (const line of lines) assertEquals((await shell.runAndCapture(line)).stderr, '');
        const { stdout } = await shell.runAndCapture('cat /g');
        assertEquals(stdout, 'one\ntwo\nthree\nfour\n');
        assertEquals([await shell.pipeOpen(), await shell.pipeOpen()], ['3', '4']);
      } finally {
        await shell.close();
        await harness.stop();
      }
    });

    await t.step('a script bash runs has the descriptors of the shell it is run from', async () => {
      const read = `bash -c 'read -u 5 x; echo "$x"; exec 5<&-'`;
      for (const line of [`exec 5< /f; ${read}`, `${read} 5< /f`]) assertEquals((await client.execString(line)).trim(), 'text');
      const out = await client.execString(`echo > /h; exec 5> /h; bash -c 'echo one >&5; exec 5>&-'; echo two >&5; exec 5>&-; cat /h`);
      assertEquals(out.trim(), 'one\ntwo');
    });

    await t.step('a job keeps the file exec opened when its shell closes it', async () => {
      const out = await client.execString('exec 5< /f; { sleep 0.2 > /dev/null; read -u 5 x; echo "$x"; } & exec 5<&-; wait');
      assertEquals(out.trim(), 'text');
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
