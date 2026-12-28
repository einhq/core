import { join } from '@std/path';
import type { MembershipChanged } from '../../../../lib/api/users.ts';
import { ADMIN_ACCESS, GUEST_UID } from '../../../../lib/access/mod.ts';
import { parseArgs } from '../../../../lib/args/mod.ts';
import { groupRole } from '../../../../lib/auth/roles.ts';
import { GroupAttrs, isGroupNode } from '../../../../vfs/types/group.ts';
import { isUserNode, UserAttrs } from '../../../../vfs/types/user.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';
import { groupManager, lastAdminRefusal, membershipWriter, membersPath, unlinkAdmin } from './group-admins.ts';
import { GROUPS_PATH, USERS_PATH } from '../../../../lib/paths.ts';

export const groupRemoveMember = async (cmd: Command): CmdReturn => {
  const flags = parseArgs(cmd.args, {});
  const groupname = flags._[0] as string;
  const username = flags._[1] as string;

  if (!groupname) {
    await cmd.writeError('group remove-member: missing group name\n');
    return 1;
  }

  if (!username) {
    await cmd.writeError('group remove-member: missing username\n');
    return 1;
  }

  const groupPath = `${GROUPS_PATH}/${groupname}`;
  const userPath = `${USERS_PATH}/${username}`;

  try {
    // Read as the administrator: a group's admin may remove someone whose account it cannot read.
    const group = await cmd.sys.vfs.get<GroupAttrs>(ADMIN_ACCESS, groupPath).catch(() => undefined);
    if (!group || !isGroupNode(group)) {
      await cmd.writeError(`group remove-member: group '${groupname}' not found\n`);
      return 1;
    }

    const manager = await groupManager(cmd.sys.vfs, cmd.access, groupname, groupPath, group.attrs.gid);
    if ('refused' in manager) {
      await cmd.writeError(`group remove-member: ${manager.refused}\n`);
      return 1;
    }
    const writer = membershipWriter(cmd.access);

    const user = await cmd.sys.vfs.get<UserAttrs>(writer, userPath).catch(() => undefined);
    if (!user) {
      await cmd.writeError(`group remove-member: user '${username}' not found\n`);
      return 1;
    }

    const lastAdmin = await lastAdminRefusal(cmd.sys.vfs, manager, groupname, groupPath, username);
    if (lastAdmin) {
      await cmd.writeError(`group remove-member: ${lastAdmin}\n`);
      return 1;
    }

    // Every account but the guest is in everyone, linked or not: taking one out marks the account
    // as well as removing its link, which alone changes nothing.
    let takenOut = false;
    if (groupRole(groupname, group.attrs.gid) === 'everyone' && isUserNode(user) && user.attrs.uid !== GUEST_UID && user.attrs.everyone !== false) {
      if (user.attrs.gid === group.attrs.gid) {
        await cmd.writeError(`group remove-member: '${groupname}' is the primary group of '${username}'\n`);
        return 1;
      }
      await cmd.sys.vfs.update<UserAttrs>(writer, userPath, { attrs: { everyone: false } });
      takenOut = true;
    }

    // A member no more is an admin no more.
    await unlinkAdmin(cmd.sys.vfs, writer, groupPath, username);

    try {
      await cmd.sys.vfs.unlink(writer, join(membersPath(groupPath), username), membersPath(groupPath), { readlink: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes('not found')) throw error;
      if (!takenOut) {
        await cmd.writeError(`group remove-member: user '${username}' is not a member of group '${groupname}'\n`);
        return 1;
      }
    }

    if (cmd.json) {
      await cmd.writeJSON({ group: groupname, user: username, action: 'removed' } satisfies MembershipChanged);
    } else {
      await cmd.write(`User '${username}' removed from group '${groupname}'\n`);
    }

    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await cmd.writeError(`group remove-member: ${message}\n`);
    return 1;
  }
};

groupRemoveMember.spec = {
  name: 'group-remove-member',
  effect: 'write' as const,
  description:
    "Remove a user from a group, and its admin role there; from users (everyone), take the account out of what is shared with every account. The administrator's, and a group's admins' where its membership is not the administrator's alone, who never remove its last admin",
  args: [
    {
      name: 'group',
      type: 'group' as const,
      description: 'group to remove the user from',
    },
    {
      name: 'user',
      type: 'user' as const,
      description: 'user to remove from the group',
    },
  ],
  flags: [],
};
