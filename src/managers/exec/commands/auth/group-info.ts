import { parseArgs } from '../../../../lib/args/mod.ts';
import type { GroupInfo } from '../../../../lib/api/mod.ts';
import { groupMembership } from '../../../../lib/auth/member-gids.ts';
import { GroupAttrs, isPrivateGroup } from '../../../../vfs/types/group.ts';
import { groupManager } from './group-admins.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';

export const groupInfo = async (cmd: Command): CmdReturn => {
  const flags = parseArgs(cmd.args, {});
  const groupname = flags._[0] as string;

  if (!groupname) {
    await cmd.writeError('group info: missing group name\n');
    return 1;
  }

  const groupPath = `${cmd.env.GROUPS_PATH}/${groupname}`;

  try {
    const group = await cmd.sys.vfs.get<GroupAttrs>(cmd.access, groupPath);
    if (!group) {
      await cmd.writeError(`group info: group '${groupname}' not found\n`);
      return 1;
    }

    // As far as the caller may list them; a group without a users directory has nobody.
    const { members, admins } = await groupMembership(cmd.sys.vfs, cmd.access, groupPath);
    const memberCount = members.length;
    const mayManage = !('refused' in await groupManager(cmd.sys.vfs, cmd.access, groupname, groupPath, group.attrs.gid));

    if (cmd.json) {
      await cmd.writeJSON(
        {
          groupname,
          gid: group.attrs.gid,
          title: group.attrs.title,
          description: group.attrs.description,
          memberCount,
          admins: [...admins].sort(),
          mayManage,
          ...(isPrivateGroup(group) ? { private: true as const } : {}),
        } satisfies GroupInfo,
      );
    } else {
      await cmd.write(`Group: ${group.attrs.title || groupname}\n`);
      await cmd.write(`GID: ${group.attrs.gid}\n`);

      if (group.attrs.description) {
        await cmd.write(`Description: ${group.attrs.description}\n`);
      }

      await cmd.write(`Members: ${memberCount}\n`);
      if (isPrivateGroup(group)) await cmd.write('Private: off at sign-in until a member turns it on (group-use)\n');
      if (admins.length > 0) await cmd.write(`Admins: ${[...admins].sort().join(', ')}\n`);
    }

    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await cmd.writeError(`group info: group '${groupname}' not found: ${message}\n`);
    return 1;
  }
};

groupInfo.spec = {
  name: 'group-info',
  effect: 'read' as const,
  description: 'Display group information: how many members it has, its admins, and whether you may change who is in it',
  args: [
    {
      name: 'groupname',
      type: 'group' as const,
      description: 'group name to look up',
    },
  ],
  flags: [],
};
