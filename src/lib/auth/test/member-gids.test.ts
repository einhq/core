/**
 * `accessOfUser`: the access an account signs in with, read from its user node, for work done on
 * its behalf, refused when the store fails while its groups are read; `withGroupsOfNow`: a
 * sign-in's access without what its account has lost since; and `membershipOf` and `isMemberOf`:
 * whether an account is in a group, and what each answers when the store fails.
 */

import { assertEquals, assertRejects } from '@std/assert';
import { type Access, ADMIN_ACCESS, GUEST_ACCESS, LINK_UID_BASE, USERS_GID } from '../../access/mod.ts';
import { createTestContext, testCommands } from '../../../testing/mod.ts';
import { accessOfUser, isMemberOf, membershipOf, withGroupsOfNow } from '../member-gids.ts';
import type { UserAttrs } from '../../../vfs/types/user.ts';

const testCtx = createTestContext({ boot: true });

Deno.test({
  name: 'accessOfUser',
  sanitizeResources: false,
  sanitizeOps: false,
}, async (t) => {
  const { vfs } = await testCtx.setup();
  const admin = await testCtx.server.createShellClient();
  const cmd = testCommands(admin);
  try {
    await cmd.shouldSucceed('group-create family --gid 7300');
    await cmd.shouldSucceed('user-create anna --uid 3100');
    await cmd.shouldSucceed('group-add-member family anna');

    await t.step('carries the uid, the primary group and every group the account is linked into', async () => {
      const userNode = await vfs.get(ADMIN_ACCESS, '/etc/users/anna');
      const access = await accessOfUser(vfs, ADMIN_ACCESS, 'anna');
      assertEquals(access.uid, 3100);
      assertEquals(access.gid, userNode.attrs.gid);
      assertEquals([...access.gids].sort(), [...new Set([USERS_GID, userNode.attrs.gid, 7300])].sort());
      assertEquals(access.admin, undefined);
    });

    await t.step('a name that is no account is refused', async () => {
      await assertRejects(() => accessOfUser(vfs, ADMIN_ACCESS, 'nobody-here'));
      await cmd.shouldSucceed('mkdir -p /etc/users/not-a-user');
      await assertRejects(() => accessOfUser(vfs, ADMIN_ACCESS, 'not-a-user'), Error, 'not a user');
    });

    await t.step('a store that fails while the groups are read refuses, rather than leave groups out', async () => {
      const children = vfs.children.bind(vfs);
      for (const failing of ['/etc/groups', '/etc/groups/family/users']) {
        vfs.children = ((access, ref, opts) => ref === failing ? Promise.reject(new Error('connection lost')) : children(access, ref, opts)) as typeof vfs.children;
        try {
          await assertRejects(() => accessOfUser(vfs, ADMIN_ACCESS, 'anna'), Error, 'connection lost');
        } finally {
          vfs.children = children;
        }
      }
    });

    await t.step('membership that cannot be read throws, or is none for whoever asks to give something', async () => {
      const anna = await vfs.get<UserAttrs>(ADMIN_ACCESS, '/etc/users/anna');
      const asked = (group: string) => [membershipOf, isMemberOf].map((ask) => ask(vfs, ADMIN_ACCESS, group, 'anna', anna));
      assertEquals(await Promise.all(asked('family')), [true, true]);
      assertEquals(await Promise.all(asked('sudo')), [false, false]);
      assertEquals(await Promise.all(asked('no-such-group')), [false, false]);

      const get = vfs.get.bind(vfs);
      for (const failing of ['/etc/groups/family', '/etc/groups/family/users/anna']) {
        vfs.get = ((access, ref, opts) => ref === failing ? Promise.reject(new Error('connection lost')) : get(access, ref, opts)) as typeof vfs.get;
        try {
          await assertRejects(() => membershipOf(vfs, ADMIN_ACCESS, 'family', 'anna', anna), Error, 'connection lost');
          assertEquals(await isMemberOf(vfs, ADMIN_ACCESS, 'family', 'anna', anna), false);
        } finally {
          vfs.get = get;
        }
      }
    });

    await t.step('a sign-in keeps the groups and roles its account still has, gains none, and is over with the account', async () => {
      await cmd.shouldSucceed('group-create crew --gid 7301 && group-create late --gid 7302');
      await cmd.shouldSucceed('group-add-member crew anna --admin && group-add-member family anna --admin');
      const signedIn: Access = { ...await accessOfUser(vfs, ADMIN_ACCESS, 'anna'), sid: 'session-1', seesHidden: true };
      assertEquals([...signedIn.adminGids!].sort(), [7300, 7301]);
      assertEquals(await withGroupsOfNow(vfs, signedIn), signedIn);

      await cmd.shouldSucceed('group-remove-member family anna && group-set-role crew anna member && group-add-member late anna');
      const { adminGids: _, ...rest } = signedIn;
      assertEquals(await withGroupsOfNow(vfs, signedIn), { ...rest, gids: signedIn.gids.filter((gid) => gid !== 7300) });

      await cmd.shouldSucceed('group-remove-member users anna');
      assertEquals((await withGroupsOfNow(vfs, signedIn))!.gids.includes(USERS_GID), false);

      await cmd.shouldSucceed('user-disable anna');
      assertEquals(await withGroupsOfNow(vfs, signedIn), undefined);
      assertEquals(await withGroupsOfNow(vfs, { ...signedIn, uid: 3999 }), undefined);
      const link: Access = { uid: LINK_UID_BASE, gid: LINK_UID_BASE, gids: [], link: { id: 'x', uid: LINK_UID_BASE } };
      for (const kept of [ADMIN_ACCESS, GUEST_ACCESS, link]) assertEquals(await withGroupsOfNow(vfs, kept), kept);
    });
  } finally {
    admin.close();
    await testCtx.teardown();
  }
});
