/**
 * A redirect to a file its mount refuses fails its one command, which does not run, with status 1
 * and the reason on stderr; what follows it on the line goes on.
 */

import { assertEquals } from '@std/assert';
import { ADMIN_ACCESS } from '../../../lib/access/mod.ts';
import { createTestContext, type ShellClient } from '../../../testing/mod.ts';
import { createTestVfs } from '../../../testing/test-vfs.ts';

const testCtx = createTestContext({ boot: true });

Deno.test({
  name: 'a redirect its mount refuses',
  sanitizeResources: false,
  sanitizeOps: false,
}, async (t) => {
  const { vfs } = await testCtx.setup();
  const client: ShellClient = await testCtx.server.createShellClient();
  const ro = await createTestVfs();
  await vfs.create(ADMIN_ACCESS, 'directory', '/', 'ro');
  await vfs.mount(ADMIN_ACCESS, '/ro', ro.vfs, { readonly: true });

  try {
    await t.step('on a read-only mount', async () => {
      assertEquals(
        await client.execString('{ echo x > /ro/no; echo "st=$?"; echo x >> /ro/no || echo or; } 2>&1'),
        '/ro/no: read-only mount, cannot modify: /ro\nst=1\n/ro/no: read-only mount, cannot modify: /ro\nor\n',
      );
    });

    await t.step('in the command store', async () => {
      assertEquals(
        await client.execString('{ echo x > /usr/bin/zz; echo "st=$?"; } 2>&1'),
        '/usr/bin/zz: create is not supported on this system backend\nst=1\n',
      );
    });

    await t.step('runs nothing of the command', async () => {
      assertEquals(await client.execString('echo k > /tmp/kept; rm /tmp/kept > /ro/no 2>/dev/null; for i in 1; do rm /tmp/kept; done > /ro/no; cat /tmp/kept'), 'k\n');
    });

    await t.step('gives the file beside it what the shell says', async () => {
      assertEquals(await client.execString('echo x 2>/tmp/said >/ro/no; cat /tmp/said'), '/ro/no: read-only mount, cannot modify: /ro\n');
    });
  } finally {
    await client.close();
    await ro.dispose();
    await testCtx.teardown();
  }
});
