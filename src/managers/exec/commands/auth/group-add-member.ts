import { join } from '@std/path';
import { ADMIN_ACCESS, GUEST_UID } from '../../../../lib/access/mod.ts';
import type { MembershipChanged, MembershipRole } from '../../../../lib/api/users.ts';
import { parseArgs } from '../../../../lib/args/mod.ts';
import { groupMembership } from '../../../../lib/auth/member-gids.ts';
import { groupRole } from '../../../../lib/auth/roles.ts';
import { GroupAttrs, isGroupNode } from '../../../../vfs/types/group.ts';
import { adminRoleRefusal, groupManager, linkAdmin, membershipWriter, membersPath } from './group-admins.ts';
import { NODE_TYPE_SOFTLINK } from '../../../../vfs/types/softlink.ts';
import { isUserNode, UserAttrs } from '../../../../vfs/types/user.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';
import { GROUPS_PATH, USERS_PATH } from '../../../../lib/paths.ts';

export const groupAddMember = async (cmd: Command): CmdReturn => {
  const flags = parseArgs(cmd.args, { boolean: ['admin'] });
  const groupname = flags._[0] as string;
  const username = flags._[1] as string;

  try {
    if (!groupname) {
      throw new Error('missing group name');
    }

    if (!username) {
      throw new Error('missing username');
    }

    const groupPath = join(GROUPS_PATH, groupname);
    const userPath = join(USERS_PATH, username);

    // Read as the administrator: a group's admin may add someone whose account it cannot read.
    const group = await cmd.sys.vfs.get<GroupAttrs>(ADMIN_ACCESS, groupPath).catch(() => undefined);
    if (!group || !isGroupNode(group)) {
      throw new Error(`group '${groupname}' not found`);
    }

    const manager = await groupManager(cmd.sys.vfs, cmd.access, groupname, groupPath, group.attrs.gid);
    if ('refused' in manager) throw new Error(manager.refused);
    const writer = membershipWriter(cmd.access);

    const user = await cmd.sys.vfs.get<UserAttrs>(writer, userPath).catch(() => undefined);
    if (!user || !isUserNode(user)) {
      throw new Error(`user '${username}' not found`);
    }

    // The guest is whoever has not signed in: putting it in a group shows the group's things to anyone.
    if (!manager.administrator && user.attrs.uid === GUEST_UID) {
      throw new Error(`only the administrator puts '${username}', whoever has not signed in, in a group`);
    }

    const refusal = flags.admin ? adminRoleRefusal(groupname, group.attrs.gid) : undefined;
    if (refusal) throw new Error(refusal);

    // Putting back an account taken out of everyone clears its mark, linked already or not.
    const putBack = groupRole(groupname, group.attrs.gid) === 'everyone' && user.attrs.everyone === false;
    if (putBack) await cmd.sys.vfs.update<UserAttrs>(writer, userPath, { attrs: { everyone: null } });

    let linked = true;
    try {
      await cmd.sys.vfs.create(
        writer,
        NODE_TYPE_SOFTLINK,
        membersPath(groupPath),
        username,
        {
          props: {
            uid: writer.uid,
            gid: writer.gid,
            mode: 0o777,
            softlink: userPath,
          },
        },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes('exists') && !message.includes('duplicate key')) throw error;
      linked = false;
    }

    const named = flags.admin ? await linkAdmin(cmd.sys.vfs, writer, groupPath, group.attrs.gid, username) : false;
    if (!linked && !named && !putBack) {
      throw new Error(`user '${username}' is already ${flags.admin ? 'an admin' : 'a member'} of group '${groupname}'`);
    }

    const membership: MembershipRole = flags.admin || (await groupMembership(cmd.sys.vfs, ADMIN_ACCESS, groupPath)).admins.includes(username) ? 'admin' : 'member';
    if (cmd.json) {
      await cmd.writeJSON({ group: groupname, user: username, action: linked ? 'added' : 'changed', membership } satisfies MembershipChanged);
    } else if (linked) {
      await cmd.write(`User '${username}' added to group '${groupname}'${membership === 'admin' ? ' as an admin' : ''}\n`);
    } else {
      await cmd.write(`User '${username}' is an admin of group '${groupname}' now\n`);
    }

    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await cmd.writeError(`group add-member: ${message}\n`);
    return 1;
  }
};

groupAddMember.spec = {
  name: 'group-add-member',
  effect: 'write' as const,
  description:
    "Add a user to a group, or with --admin as an admin of it; to users (everyone), put back an account taken out of it. The administrator's, and a group's admins' where its membership is not the administrator's alone",
  args: [
    {
      name: 'group',
      type: 'group' as const,
      description: 'group to add the user to',
    },
    {
      name: 'user',
      type: 'user' as const,
      description: 'user to add to the group',
    },
  ],
  flags: [
    { name: 'admin', type: 'bool' as const, description: 'make the user an admin of the group, a member already or not' },
  ],
};
