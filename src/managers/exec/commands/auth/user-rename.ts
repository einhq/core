import { join } from '@std/path';
import { ADMIN_ACCESS } from '../../../../lib/access/mod.ts';
import type { UserRenamed } from '../../../../lib/api/users.ts';
import { parseArgs } from '../../../../lib/args/mod.ts';
import { ADMINS_DIR, isMembership, MEMBERS_DIR } from '../../../../lib/auth/member-gids.ts';
import { userRole } from '../../../../lib/auth/roles.ts';
import { type GroupAttrs, isGroupNode } from '../../../../vfs/types/group.ts';
import { isUserNode, type UserAttrs } from '../../../../vfs/types/user.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';
import { groupMoves, makeMoves, newNameProblem, renameInModuleGroups, renameInModules, renameInMounts, renameInSettings, warnings } from './rename.ts';
import { endSessionsOf } from './sessions.ts';
import { GROUPS_PATH, USERS_PATH } from '../../../../lib/paths.ts';

export const userRename = async (cmd: Command): CmdReturn => {
  const flags = parseArgs(cmd.args);
  const [from, to] = flags._.map(String);
  const fail = async (message: string): Promise<number> => {
    await cmd.writeError(`user rename: ${message}\n`);
    return 1;
  };

  if (!from || !to) return await fail('a username and the new one are needed');

  const { vfs } = cmd.sys;
  const userPath = join(USERS_PATH, from);

  try {
    const user = await vfs.get<UserAttrs>(cmd.access, userPath).catch(() => undefined);
    if (!user || !isUserNode(user)) return await fail(`user '${from}' not found`);
    const { uid, name } = user.attrs;
    // Boot finds the administrator and the guest by their names, and makes one that is not there.
    if (userRole(from, uid)) return await fail(`'${from}' is a built-in account`);
    const problem = await newNameProblem(cmd, to);
    if (problem) return await fail(problem);

    // A membership, and an admin's role, counts only while its link is named after the account it points at.
    const moves = [];
    const groups = (await vfs.children<GroupAttrs>(cmd.access, GROUPS_PATH)).filter((entry) => isGroupNode(entry.node));
    for (const group of groups) {
      for (const dir of [MEMBERS_DIR, ADMINS_DIR]) {
        const members = join(GROUPS_PATH, group.name, dir);
        const link = await vfs.get(ADMIN_ACCESS, join(members, from), { follow: false }).catch(() => undefined);
        if (link && isMembership(members, from, link)) moves.push({ from: join(members, from), to: join(members, to) });
      }
    }
    moves.push({ from: userPath, to: join(USERS_PATH, to) });
    const home = join(cmd.env.HOMES_PATH, from);
    if (await vfs.exists(ADMIN_ACCESS, home, { follow: false })) moves.push({ from: home, to: join(cmd.env.HOMES_PATH, to) });

    let relinked = await makeMoves(cmd, moves);
    // Their own group is named after them.
    const own = groups.find((group) => group.name === from && group.node.attrs.gid === uid);
    if (own) relinked += await makeMoves(cmd, await groupMoves(cmd, from, to));

    // An account made without a name of its own is shown by its username, and so is its group.
    if (name === from) await vfs.update<UserAttrs>(cmd.access, join(USERS_PATH, to), { attrs: { name: to } });
    if (own?.node.attrs.title === from) await vfs.update<GroupAttrs>(cmd.access, join(GROUPS_PATH, to), { attrs: { title: to } });

    const { lines, warn } = warnings(cmd);
    const settings = await renameInSettings(cmd, warn, 'user', from, to);
    if (own) settings.push(...await renameInSettings(cmd, warn, 'group', from, to));
    const modules = own ? await renameInModuleGroups(cmd, from, to) : [];
    if (own) await renameInMounts(cmd, from, to);
    // The group first, so that what the account's name is kept in is where the group's new name says.
    const withGroup = own ? await renameInModules(cmd, warn, 'group', from, to) : undefined;
    const followed = (await renameInModules(cmd, warn, 'user', from, to)).filter((command) => withGroup?.includes(command) ?? true);

    if (cmd.json) await cmd.writeJSON({ from, username: to, uid, relinked, settings, modules, followed, warnings: lines } satisfies UserRenamed);
    else await cmd.write(`User '${from}' is '${to}' now, and signs in with it; ${relinked} link(s) followed\n`);

    // Last, since the caller may be the account itself: its open shells have its old home as theirs.
    await endSessionsOf(cmd, uid);
    return 0;
  } catch (error) {
    return await fail(error instanceof Error ? error.message : String(error));
  }
};

userRename.spec = {
  name: 'user-rename',
  admin: true,
  effect: 'write' as const,
  description:
    "Change an account's username: its home, its own group, its memberships, the links to them, the settings that name it and what modules keep by its name follow, what it owns and made stays its own, and its open sessions end",
  args: [
    { name: 'username', type: 'user' as const, description: 'the account' },
    { name: 'new-username', type: 'string' as const, description: 'its new username, which no account or group has' },
  ],
  flags: [],
  examples: ['user-rename helen helen.okafor'],
};
