/**
 * Boot when the mount of `/` fails: it ends there, and sets nothing up on the root it was given.
 */

import { assertEquals, assertRejects } from '@std/assert';
import { ADMIN_ACCESS } from '../../lib/access/mod.ts';
import { INIT_PATH, USERS_PATH } from '../../lib/paths.ts';
import { LocalNodeVFS } from '../../vfs/mod.ts';
import { SystemTestHarness } from '../../testing/mod.ts';

Deno.test({ name: 'boot ends when the root cannot be mounted', sanitizeResources: false, sanitizeOps: false }, async () => {
  const mounts: LocalNodeVFS[] = [];
  const mount = LocalNodeVFS.prototype.mount;
  LocalNodeVFS.prototype.mount = function (...args) {
    mounts.push(this);
    return mount.apply(this, args);
  };
  // A file root asks for PostgreSQL, which the harness has none of.
  const harness = new SystemTestHarness({ ssh: false, boot: true, env: { EXTERNAL_FILE_ROOT_PATH: '/nowhere' } });
  try {
    await assertRejects(() => harness.start(), Error, 'startup script failed with exit code 1');
    const [root] = mounts;
    assertEquals(await root.exists(ADMIN_ACCESS, `${USERS_PATH}/admin`), false);
    assertEquals(await root.exists(ADMIN_ACCESS, INIT_PATH), false);
  } finally {
    LocalNodeVFS.prototype.mount = mount;
    await harness.stop();
  }
});
