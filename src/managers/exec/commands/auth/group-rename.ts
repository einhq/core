import { join } from '@std/path';
import type { GroupRenamed } from '../../../../lib/api/users.ts';
import { parseArgs } from '../../../../lib/args/mod.ts';
import { groupRole } from '../../../../lib/auth/roles.ts';
import { type GroupAttrs, isGroupNode } from '../../../../vfs/types/group.ts';
import { isUserNode, type UserAttrs } from '../../../../vfs/types/user.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';
import { groupMoves, makeMoves, newNameProblem, renameInModuleGroups, renameInModules, renameInMounts, renameInSettings, warnings } from './rename.ts';
import { GROUPS_PATH, USERS_PATH } from '../../../../lib/paths.ts';

export const groupRename = async (cmd: Command): CmdReturn => {
  const flags = parseArgs(cmd.args);
  const [from, to] = flags._.map(String);
  const fail = async (message: string): Promise<number> => {
    await cmd.writeError(`group rename: ${message}\n`);
    return 1;
  };

  if (!from || !to) return await fail('a group and its new name are needed');

  try {
    const group = await cmd.sys.vfs.get<GroupAttrs>(cmd.access, join(GROUPS_PATH, from)).catch(() => undefined);
    if (!group || !isGroupNode(group)) return await fail(`group '${from}' not found`);
    const { gid, title } = group.attrs;
    // Boot finds these by their names, and makes one that is not there.
    if (groupRole(from, gid)) return await fail(`'${from}' is a built-in group`);
    // An account and its own group have one name.
    const account = await cmd.sys.vfs.get<UserAttrs>(cmd.access, join(USERS_PATH, from)).catch(() => undefined);
    if (account && isUserNode(account) && account.attrs.uid === gid) return await fail(`'${from}' is the own group of the user '${from}'; rename the user (user-rename)`);
    const problem = await newNameProblem(cmd, to);
    if (problem) return await fail(problem);

    const relinked = await makeMoves(cmd, await groupMoves(cmd, from, to));
    if (title === from) await cmd.sys.vfs.update<GroupAttrs>(cmd.access, join(GROUPS_PATH, to), { attrs: { title: to } });
    const { lines, warn } = warnings(cmd);
    const settings = await renameInSettings(cmd, warn, 'group', from, to);
    const modules = await renameInModuleGroups(cmd, from, to);
    await renameInMounts(cmd, from, to);
    const followed = await renameInModules(cmd, warn, 'group', from, to);

    if (cmd.json) await cmd.writeJSON({ from, groupname: to, gid, relinked, settings, modules, followed, warnings: lines } satisfies GroupRenamed);
    else await cmd.write(`Group '${from}' is '${to}' now; ${relinked} link(s) followed\n`);
    return 0;
  } catch (error) {
    return await fail(error instanceof Error ? error.message : String(error));
  }
};

groupRename.spec = {
  name: 'group-rename',
  admin: true,
  effect: 'write' as const,
  description:
    "Change a group's name: its home, its members, the links into them, the settings that name it, the modules kept to it, the saved mounts it may use and what modules keep by its name follow, and what is shared with it stays shared with it",
  args: [
    { name: 'groupname', type: 'group' as const, description: 'the group' },
    { name: 'new-name', type: 'string' as const, description: 'its new name, which no group or account has' },
  ],
  flags: [],
  examples: ['group-rename family wrenfields'],
};
