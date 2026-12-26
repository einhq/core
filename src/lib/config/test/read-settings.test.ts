/**
 * What the settings' readers make of a file they cannot read: one that is missing, refused or no
 * file sets nothing, and any other failure rejects and is not remembered.
 */

import { assertEquals, assertRejects } from '@std/assert';
import { createTestContext, testCommands } from '../../../testing/mod.ts';
import type { ModuleVFS } from '../../../vfs/node-vfs.ts';
import { ResourceNotFoundError } from '../../../registries/types.ts';
import { ADMIN_ACCESS, GUEST_ACCESS } from '../../access/constants.ts';
import { readSecret, readSettings, readSystemSettings, sshPasswordsAllowed } from '../read-settings.ts';

const testCtx = createTestContext({ boot: true });

/** `vfs` whose `method` rejects for `path` while `broken()`, as when the database does not answer. */
const failingOn = (vfs: ModuleVFS, method: 'open' | 'children', path: string, broken: () => boolean, error = new Error('connection terminated')): ModuleVFS =>
  new Proxy(vfs, {
    get(target, name) {
      const value = Reflect.get(target, name, target);
      if (typeof value !== 'function') return value;
      if (name !== method) return value.bind(target);
      return (...args: unknown[]) => args[1] === path && broken() ? Promise.reject(error) : value.apply(target, args);
    },
  });

Deno.test({
  name: 'reading the settings files',
  sanitizeResources: false,
  sanitizeOps: false,
}, async (t) => {
  const { vfs } = await testCtx.setup();
  const admin = await testCtx.server.createShellClient();
  const cmd = testCommands(admin);

  try {
    await cmd.shouldSucceed('mkdir -p /etc/config.d');
    await cmd.shouldSucceed('config set CFG_SSH_PASSWORD_AUTH false');

    for (
      const [method, path] of [
        ['open', '/etc/config'],
        ['open', '/etc/environment'],
        ['children', '/etc/config.d'],
      ] as const
    ) {
      await t.step(`a failed ${method} of ${path} rejects, and the next read has the settings`, async () => {
        let broken = true;
        const failing = failingOn(vfs, method, path, () => broken);
        await assertRejects(() => sshPasswordsAllowed(failing), Error, 'connection terminated');
        // `readSettings` has the deployment's settings from its caller's environment, not from the file.
        const now = readSettings({ sys: { vfs: failing }, env: {} }, GUEST_ACCESS);
        if (path === '/etc/environment') await now;
        else await assertRejects(() => now, Error, 'connection terminated');
        broken = false;
        assertEquals(await sshPasswordsAllowed(failing), false);
        // Kept from here on, so a file that cannot be read now is not asked again.
        broken = true;
        assertEquals(await sshPasswordsAllowed(failing), false);
      });
    }

    await t.step('a folder, a dangling link, a loop of links and a refused file set nothing', async () => {
      await cmd.shouldSucceed('mkdir /etc/config.d/folder');
      await cmd.shouldSucceed('ln -s /usr/modules/gone/etc/config /etc/config.d/gone');
      await cmd.shouldSucceed('ln -s /etc/config.d/loop /etc/config.d/loop');
      await cmd.shouldSucceed(`echo "export CFG_EXAMPLE='x'" > /etc/config.d/refused && chmod 0600 /etc/config.d/refused`);
      try {
        assertEquals(await sshPasswordsAllowed(vfs), false);
        assertEquals((await readSystemSettings(vfs)).CFG_EXAMPLE, 'x');
        const settings = await readSettings({ sys: { vfs }, env: {} }, GUEST_ACCESS);
        assertEquals([settings.CFG_SSH_PASSWORD_AUTH, settings.CFG_EXAMPLE], ['false', undefined]);
        await cmd.shouldSucceed('config list');
      } finally {
        await cmd.shouldSucceed('rm -r /etc/config.d/folder && rm /etc/config.d/gone /etc/config.d/loop /etc/config.d/refused');
      }
    });
    await t.step("a module's file that lost its content is left out; the administrator's rejects", async () => {
      await cmd.shouldSucceed(`echo "export CFG_EXAMPLE='x'" > /etc/config.d/lost`);
      const lose = (path: string) => failingOn(vfs, 'open', path, () => true, new ResourceNotFoundError(path));
      const settings = await readSystemSettings(lose('/etc/config.d/lost'));
      assertEquals([settings.CFG_SSH_PASSWORD_AUTH, settings.CFG_EXAMPLE], ['false', undefined]);
      const lost = lose('/etc/config');
      await assertRejects(() => readSystemSettings(lost), ResourceNotFoundError);
      await cmd.shouldSucceed('rm /etc/config.d/lost');
    });

    await t.step('a new file whose content is not made yet sets nothing', async () => {
      await vfs.create(ADMIN_ACCESS, 'file', '/etc', 'keys', { props: { mode: 0o600 }, attrs: { name: 'keys', mimetype: 'text/plain', size: 0 } });
      const unmade = failingOn(vfs, 'open', '/etc/keys', () => true, new ResourceNotFoundError('keys'));
      assertEquals(await readSecret(unmade, 'CFG_EXAMPLE_KEY'), undefined);
      await assertRejects(() => readSecret(failingOn(vfs, 'open', '/etc/keys', () => true), 'CFG_EXAMPLE_KEY'), Error, 'connection terminated');
    });

    await t.step('user-create makes nothing when the default groups cannot be read', async () => {
      const open = vfs.open;
      // A write, so that nothing read before is kept
      await cmd.shouldSucceed('config set CFG_SSH_PASSWORD_AUTH false');
      vfs.open = ((...args: Parameters<typeof open>) =>
        args[1] === '/etc/environment' ? Promise.reject(new Error('connection terminated')) : open.apply(vfs, args)) as typeof open;
      try {
        await cmd.shouldFail('user-create anna');
      } finally {
        vfs.open = open;
      }
      await cmd.shouldFail('stat /etc/users/anna');
      await cmd.shouldSucceed('user-create anna');
    });
  } finally {
    admin.close();
    await testCtx.teardown();
  }
});
