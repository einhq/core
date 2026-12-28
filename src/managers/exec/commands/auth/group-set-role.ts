import { join } from '@std/path';
import { ADMIN_ACCESS } from '../../../../lib/access/mod.ts';
import type { MembershipChanged, MembershipRole } from '../../../../lib/api/users.ts';
import { parseArgs } from '../../../../lib/args/mod.ts';
import { groupMembership } from '../../../../lib/auth/member-gids.ts';
import { GroupAttrs, isGroupNode } from '../../../../vfs/types/group.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';
import { adminRoleRefusal, groupManager, lastAdminRefusal, linkAdmin, membershipWriter, unlinkAdmin } from './group-admins.ts';
import { GROUPS_PATH } from '../../../../lib/paths.ts';

const ROLES: readonly MembershipRole[] = ['member', 'admin'];

export const groupSetRole = async (cmd: Command): CmdReturn => {
  const flags = parseArgs(cmd.args, {});
  const [groupname, username, role] = flags._.map(String);
  const fail = async (message: string): Promise<number> => {
    await cmd.writeError(`group set-role: ${message}\n`);
    return 1;
  };

  if (!groupname) return await fail('missing group name');
  if (!username) return await fail('missing username');
  if (!ROLES.includes(role as MembershipRole)) return await fail(`the role is member or admin, got '${role ?? ''}'`);

  const groupPath = join(GROUPS_PATH, groupname);
  try {
    const group = await cmd.sys.vfs.get<GroupAttrs>(ADMIN_ACCESS, groupPath).catch(() => undefined);
    if (!group || !isGroupNode(group)) return await fail(`group '${groupname}' not found`);

    const manager = await groupManager(cmd.sys.vfs, cmd.access, groupname, groupPath, group.attrs.gid);
    if ('refused' in manager) return await fail(manager.refused);
    const writer = membershipWriter(cmd.access);

    const { members } = await groupMembership(cmd.sys.vfs, ADMIN_ACCESS, groupPath);
    if (!members.includes(username)) return await fail(`user '${username}' is not a member of group '${groupname}'`);

    let changed: boolean;
    if (role === 'admin') {
      const refusal = adminRoleRefusal(groupname, group.attrs.gid);
      if (refusal) return await fail(refusal);
      changed = await linkAdmin(cmd.sys.vfs, writer, groupPath, group.attrs.gid, username);
    } else {
      const lastAdmin = await lastAdminRefusal(cmd.sys.vfs, manager, groupname, groupPath, username);
      if (lastAdmin) return await fail(lastAdmin);
      changed = await unlinkAdmin(cmd.sys.vfs, writer, groupPath, username);
    }

    if (cmd.json) {
      await cmd.writeJSON({ group: groupname, user: username, action: 'changed', membership: role as MembershipRole } satisfies MembershipChanged);
    } else {
      await cmd.write(`User '${username}' is ${changed ? 'now' : 'already'} ${role === 'admin' ? 'an admin' : 'a member'} of group '${groupname}'\n`);
    }
    return 0;
  } catch (error) {
    return await fail(error instanceof Error ? error.message : String(error));
  }
};

groupSetRole.spec = {
  name: 'group-set-role',
  effect: 'write' as const,
  description:
    "Make a member of a group an admin of it, or a member only. The administrator's, and a group's admins' where its membership is not the administrator's alone, who never take the role from its last admin",
  args: [
    { name: 'group', type: 'group' as const, description: 'group the user is a member of' },
    { name: 'user', type: 'user' as const, description: 'member whose role to set' },
    { name: 'role', type: 'string' as const, description: 'member or admin' },
  ],
  flags: [],
};
