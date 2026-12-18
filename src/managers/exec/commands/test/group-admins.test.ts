/**
 * A group's admins (EIN-2038): they edit what the group may read, but not what the administrator
 * owns; they add and remove the group's members and name its admins, where its membership is not
 * the administrator's alone, and never take the role from its last admin; the group list and the
 * access dialog's answer name them. Run on the memory store,
 * and on PostgreSQL when EIN_TEST_PG is set.
 */

import { assert, assertEquals, assertFalse, assertRejects } from '@std/assert';
import { type Access, ADMIN_ACCESS, storedAccess, verifyAccess } from '../../../../lib/access/mod.ts';
import type { AccessInfo, GroupEntry, GroupInfo, GroupMember, MembershipChanged, UserEntry, Whoami } from '../../../../lib/api/mod.ts';
import { accessOfUser } from '../../../../lib/auth/member-gids.ts';
import { writeModuleGroups } from '../../../../modules/audience.ts';
import { PG_URL, pgTestContext } from '../../../../testing/gates.ts';
import { createTestContext, type ShellClient, testCommands } from '../../../../testing/mod.ts';
import type { SystemTestOptions } from '../../../../testing/system-test-harness.ts';

const FAMILY = 7400;
const FRIENDS = 7401;

const scenario = (options: SystemTestOptions) => async (t: Deno.TestContext) => {
  const testCtx = createTestContext({ boot: true, ...options });
  const { vfs } = await testCtx.setup();
  const admin = await testCtx.server.createShellClient();
  const cmd = testCommands(admin);
  const shells: ShellClient[] = [];
  const signIn = async (username: string) => {
    const shell = await testCtx.server.createShellClient({ username, password: 'hunter2' });
    shells.push(shell);
    return shell;
  };
  const accessOf = (username: string): Promise<Access> => accessOfUser(vfs, ADMIN_ACCESS, username);
  const writes = async (username: string, path: string) => verifyAccess(await accessOf(username), (await vfs.get(ADMIN_ACCESS, path)).props, 'w');
  const fails = async (shell: ShellClient, command: string, message: string) => {
    const result = await shell.exec(command);
    assertFalse(result.success, `${command} succeeded`);
    assert(result.error?.includes(message), `${command}: ${result.error}`);
  };

  try {
    await t.step('setup: two groups, their members, and what one of them is shared', async () => {
      await cmd.shouldSucceed(`group-create family --gid ${FAMILY} && group-create friends --gid ${FRIENDS}`);
      for (const name of ['anna', 'bo', 'cecilia', 'dan', 'eva']) {
        await cmd.shouldSucceed(`user-create ${name} && user-passwd ${name} --new-password hunter2`);
      }
      await cmd.shouldSucceed('group-add-member family anna --admin && group-add-member family bo && group-add-member family eva');
      await cmd.shouldSucceed('group-add-member friends cecilia --admin');
      // bo's album, the family's to view; another shared by an access-list entry; one the administrator owns.
      await cmd.shouldSucceed('mkdir -p /share && chmod 0755 /share');
      await cmd.shouldSucceed(`mkdir /share/summer && chown bo:family /share/summer && chmod 0750 /share/summer`);
      await cmd.shouldSucceed(`mkdir /share/winter && chown bo:bo /share/winter && chmod 0700 /share/winter && acl -m g:family:r-x /share/winter`);
      await cmd.shouldSucceed(`mkdir /share/system && chown admin:family /share/system && chmod 0750 /share/system`);
      await cmd.shouldSucceed(`mkdir /share/private && chown bo:bo /share/private && chmod 0700 /share/private`);
    });

    await t.step('a member views what the group may, and edits none of it', async () => {
      const access = await accessOf('bo');
      assertEquals(access.adminGids, undefined);
      assert(verifyAccess(await accessOf('eva'), (await vfs.get(ADMIN_ACCESS, '/share/summer')).props, 'r'));
      assertFalse(await writes('eva', '/share/summer'));
      assertFalse(await writes('eva', '/share/winter'));
    });

    await t.step("an admin edits what the group may read, by the node's group or an access-list entry, and passes where it passes", async () => {
      assertEquals((await accessOf('anna')).adminGids, [FAMILY]);
      assert(await writes('anna', '/share/summer'));
      assert(await writes('anna', '/share/winter'));
      assertFalse(verifyAccess(await accessOf('anna'), (await vfs.get(ADMIN_ACCESS, '/share/private')).props, 'r'));
      assertFalse(await writes('anna', '/share/private'));
      const anna = await signIn('anna');
      await testCommands(anna).shouldSucceed('mkdir /share/summer/day-one && echo hello > /share/winter/note.txt');
      assertEquals((await anna.execJson<Whoami>('user-whoami')).adminGids, [FAMILY]);
    });

    await t.step("never what the administrator owns, the group's membership folders among it", async () => {
      assertFalse(await writes('anna', '/share/system'));
      assertFalse(await writes('anna', '/etc/groups/family/users'));
      assertFalse(await writes('anna', '/etc/groups/family/admins'));
      assertFalse(await writes('anna', '/etc/groups/family'));
      const anna = await signIn('anna');
      assertFalse((await anna.exec('ln -s /etc/users/dan /etc/groups/family/users/dan')).success);
      assertFalse((await anna.exec('ln -s /etc/users/bo /etc/groups/family/admins/bo')).success);
      assertFalse((await anna.exec('rm /etc/groups/family/users/bo')).success);
    });

    await t.step('an admin of another group edits nothing of this one, nor changes who is in it', async () => {
      assertEquals((await accessOf('cecilia')).adminGids, [FRIENDS]);
      assertFalse(await writes('cecilia', '/share/summer'));
      const cecilia = await signIn('cecilia');
      await fails(cecilia, 'group-add-member family dan', "only the administrator or an admin of 'family'");
      const eva = await signIn('eva');
      await fails(eva, 'group-add-member family dan', "only the administrator or an admin of 'family'");
      await fails(eva, 'group-set-role family eva admin', "only the administrator or an admin of 'family'");
    });

    await t.step("a group's admin adds and removes its members and names its admins", async () => {
      const anna = await signIn('anna');
      const added = await anna.execJson<MembershipChanged>('group-add-member family dan');
      assertEquals(added, { group: 'family', user: 'dan', action: 'added', membership: 'member' });
      assertEquals((await accessOf('dan')).gids.includes(FAMILY), true);
      assertEquals(await anna.execJson<MembershipChanged>('group-set-role family dan admin'), {
        group: 'family',
        user: 'dan',
        action: 'changed',
        membership: 'admin',
      });
      assert(await writes('dan', '/share/summer'));
      const members = await anna.execJson<GroupMember[]>('group-members family');
      assertEquals(Object.fromEntries(members.map((member) => [member.username, member.membership])), {
        anna: 'admin',
        bo: 'member',
        dan: 'admin',
        eva: 'member',
      });
      const info = await anna.execJson<GroupInfo>('group-info family');
      assertEquals([info.memberCount, info.admins, info.mayManage], [4, ['anna', 'dan'], true]);
      assertEquals((await (await signIn('eva')).execJson<GroupInfo>('group-info family')).mayManage, false);
      // Settings lists the groups with their admins, and which of them the reader manages.
      const listed = (entries: GroupEntry[], name: string) => entries.find((group) => group.groupname === name);
      const asAnna = await anna.execJson<GroupEntry[]>('group-list --members');
      assertEquals([listed(asAnna, 'family')?.admins, listed(asAnna, 'family')?.mayManage], [['anna', 'dan'], true]);
      assertEquals(listed(asAnna, 'friends')?.mayManage, false);
      assertEquals(listed(await (await signIn('eva')).execJson<GroupEntry[]>('group-list --members'), 'family')?.mayManage, false);
      assertEquals(listed(await admin.execJson<GroupEntry[]>('group-list --members'), 'friends')?.mayManage, true);
      assertEquals(listed(await admin.execJson<GroupEntry[]>('group-list'), 'family')?.admins, undefined);
      // And the accounts, whom the group's admin adds from.
      assert((await anna.execJson<UserEntry[]>('user-list')).some((user) => user.username === 'cecilia'));
      const groups = await anna.execJson<GroupEntry[]>('user-groups anna');
      assertEquals(groups.find((group) => group.groupname === 'family')?.membership, 'admin');
      await fails(anna, 'group-add-member family guest', "only the administrator puts 'guest', whoever has not signed in, in a group");
      await testCommands(anna).shouldSucceed('group-remove-member family eva');
      assertFalse((await accessOf('eva')).gids.includes(FAMILY));
    });

    await t.step("the membership of the groups made at boot, devices and a module's stays the administrator's", async () => {
      await writeModuleGroups(vfs, 'board-games', ['players']);
      await cmd.shouldSucceed('group-create players && group-add-member players anna --admin');
      for (const group of ['users', 'ssh', 'sudo', 'devices', 'players']) {
        if (group !== 'players') await cmd.shouldSucceed(`group-add-member ${group} anna --admin`);
        const anna = await signIn('anna');
        await fails(anna, `group-add-member ${group} dan`, `who is in '${group}' is the administrator's to change`);
        await fails(anna, `group-set-role ${group} anna member`, `who is in '${group}' is the administrator's to change`);
      }
      await cmd.shouldSucceed('group-set-role users anna member && group-set-role ssh anna member && group-set-role sudo anna member');
      await cmd.shouldSucceed('group-set-role devices anna member && group-set-role players anna member');
    });

    await t.step('nobody is an admin of admin or guest, but the administrator names one of users', async () => {
      await cmd.shouldFailWith('group-add-member admin anna --admin', "'admin' has no admins");
      await cmd.shouldFailWith('group-add-member guest anna --admin', "'guest' has no admins");
      await cmd.shouldSucceed('group-set-role users bo admin');
      await cmd.shouldSucceed('mkdir /share/everyone && chown eva:users /share/everyone && chmod 0750 /share/everyone');
      assert(await writes('bo', '/share/everyone'));
      assertFalse(await writes('bo', '/etc/users'));
      assertFalse(await writes('bo', '/home'));
      await cmd.shouldSucceed('group-set-role users bo member');
      assertFalse(await writes('bo', '/share/everyone'));
    });

    await t.step('a group is never left without an admin by its admins', async () => {
      const dan = await signIn('dan');
      await testCommands(dan).shouldSucceed('group-set-role family anna member');
      await fails(dan, 'group-set-role family dan member', "'dan' is the last admin of 'family'");
      await fails(dan, 'group-remove-member family dan', "'dan' is the last admin of 'family'");
      await cmd.shouldSucceed('group-set-role family anna admin');
      await testCommands(dan).shouldSucceed('group-remove-member family dan');
    });

    await t.step('losing the role takes the edit away at the next sign-in, and the managing at once', async () => {
      const before = await signIn('anna');
      await cmd.shouldSucceed('group-set-role family anna member');
      assertEquals((await accessOf('anna')).adminGids, undefined);
      assertFalse(await writes('anna', '/share/summer'));
      await fails(before, 'group-add-member family eva', "only the administrator or an admin of 'family'");
      await cmd.shouldSucceed('group-set-role family anna admin && group-remove-member family anna');
      assertEquals((await accessOf('anna')).adminGids, undefined);
      assertEquals((await cmd.shouldSucceed('ls /etc/groups/family/admins')).data, []);
    });

    await t.step('access-info names who edits as an admin, and why', async () => {
      await cmd.shouldSucceed('group-add-member family cecilia --admin');
      const info = await admin.execJson<AccessInfo>('access-info /share/summer');
      const cecilia = info.effective.find((entry) => entry.username === 'cecilia');
      assertEquals([cecilia?.level, cecilia?.via, cecilia?.viaGroup], ['edit', 'group-admin', 'family']);
      assertEquals(info.effective.find((entry) => entry.username === 'bo')?.via, 'owner');
      assertEquals(info.grants.find((grant) => grant.name === 'family')?.admins, 1);
      // The dialog names them under any grant to the group, an unsaved one too.
      assertEquals(info.groups.find((group) => group.groupname === 'family')?.admins, [{ username: 'cecilia', title: 'cecilia' }]);
      assertEquals(info.groups.find((group) => group.groupname === 'users')?.admins, undefined);
      const system = await admin.execJson<AccessInfo>('access-info /share/system');
      assertEquals(system.grants.find((grant) => grant.name === 'family')?.admins, undefined);
      assertEquals(system.effective.find((entry) => entry.username === 'cecilia')?.level, 'view');
    });

    await t.step('a renamed account stays an admin, and a deleted one leaves no role behind', async () => {
      await cmd.shouldSucceed('user-rename cecilia cilla');
      assertEquals((await accessOf('cilla')).adminGids?.includes(FAMILY), true);
      await cmd.shouldSucceed('user-delete cilla');
      await cmd.shouldSucceed('user-create cilla && user-passwd cilla --new-password hunter2 && group-add-member family cilla');
      assertFalse((await accessOf('cilla')).adminGids?.includes(FAMILY) ?? false);
    });

    await t.step('a stored session keeps its admin gids, and none outside its groups', () => {
      assertEquals(storedAccess({ uid: 3, gid: 3, gids: [3, FAMILY], adminGids: [FAMILY, FRIENDS] }).adminGids, [FAMILY]);
      assertEquals(storedAccess({ uid: 3, gid: 3, gids: [3], adminGids: 'x' }).adminGids, undefined);
    });

    await t.step('the commands refuse an unknown role and a non-member', async () => {
      await cmd.shouldFailWith('group-set-role family bo owner', 'the role is member or admin');
      await cmd.shouldFailWith('group-set-role family dan admin', "user 'dan' is not a member of group 'family'");
      await assertRejects(() => accessOf('nobody'));
    });
  } finally {
    for (const shell of shells) shell.close();
    admin.close();
    await testCtx.teardown();
  }
};

Deno.test({ name: "a group's admins: memory store", sanitizeResources: false, sanitizeOps: false }, scenario({}));

Deno.test({ name: "a group's admins: PostgreSQL", ignore: !PG_URL, sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const pg = pgTestContext();
  try {
    await scenario({ pg: { pool: pg.pool, prefix: pg.prefix } })(t);
  } finally {
    await pg.teardown();
  }
});
