/** The record of deleted accounts, and how its entries follow the person they name. */

import { assertEquals } from '@std/assert';
import { ADMIN_ACCESS } from '../../access/mod.ts';
import { ETC_PATH, FORMER_USERS_PATH } from '../../paths.ts';
import { readText } from '../../ssh/files.ts';
import { createTestVfs } from '../../../testing/test-vfs.ts';
import { readFormerUsers, recordFormerUser, repointFormerUsers } from '../former-users.ts';

Deno.test('former users follow the person they name when it moves', async () => {
  const { vfs, dispose } = await createTestVfs();
  try {
    await vfs.ensure(ADMIN_ACCESS, 'directory', '/', ETC_PATH.slice(1));
    // No file, nothing to change, and none is made.
    assertEquals(await repointFormerUsers(vfs, '/people/greta', '/people/Greta'), 0);
    assertEquals(await vfs.exists(ADMIN_ACCESS, FORMER_USERS_PATH), false);

    await recordFormerUser(vfs, { uid: 3100, username: 'greta', title: 'Greta Holm', personPath: '/people/greta' });
    await recordFormerUser(vfs, { uid: 3101, username: 'gretas', personPath: '/people/greta-2' });
    assertEquals(await repointFormerUsers(vfs, '/people/greta', '/people/Greta_Holm'), 1);

    const former = await readFormerUsers(vfs);
    assertEquals(former.get(3100), { uid: 3100, username: 'greta', title: 'Greta Holm', personPath: '/people/Greta_Holm' });
    assertEquals(former.get(3101)?.personPath, '/people/greta-2');

    const text = await readText(vfs, ADMIN_ACCESS, FORMER_USERS_PATH);
    assertEquals(await repointFormerUsers(vfs, '/people/nobody', '/people/Nobody'), 0);
    assertEquals(await readText(vfs, ADMIN_ACCESS, FORMER_USERS_PATH), text);
  } finally {
    await dispose();
  }
});
