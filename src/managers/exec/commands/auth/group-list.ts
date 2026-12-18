import { join } from '@std/path';
import { isAdmin } from '../../../../lib/access/mod.ts';
import { parseArgs } from '../../../../lib/args/mod.ts';
import { accountOfUid } from '../../../../lib/auth/display-account.ts';
import { ADMINS_DIR, memberNames, MEMBERS_DIR } from '../../../../lib/auth/member-gids.ts';
import { groupRole } from '../../../../lib/auth/roles.ts';
import { moduleFeatureGroups } from '../../../../modules/audience.ts';
import { isFeatureGroup } from '../../../../lib/auth/roles.ts';
import { groupHomePath } from '../../../../lib/paths.ts';
import { GroupAttrs, isGroupNode, isPrivateGroup } from '../../../../vfs/types/group.ts';
import { groupManager } from './group-admins.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';
import type { GroupEntry } from '../../../../lib/api/mod.ts';

export const groupList = async (cmd: Command): CmdReturn => {
  const flags = parseArgs(cmd.args, {
    boolean: ['members'],
  });

  try {
    const children = await cmd.sys.vfs.children<GroupAttrs>(cmd.access, cmd.env.GROUPS_PATH);
    // `/etc/groups` may hold other nodes beside the groups; only a group node is one.
    const groups = children.filter((entry) => isGroupNode(entry.node));

    // Each group's membership and admin links, listed as the caller: a `users` directory the caller
    // may not list leaves that group's members out, and a group nobody was made an admin of has no
    // `admins` directory.
    const membersPaths = groups.map((g) => join(cmd.env.GROUPS_PATH, g.name, MEMBERS_DIR));
    const adminsPaths = groups.map((g) => join(cmd.env.GROUPS_PATH, g.name, ADMINS_DIR));
    const [listings, adminListings] = flags.members
      ? await Promise.all([cmd.sys.vfs.childrenMany(cmd.access, membersPaths), cmd.sys.vfs.childrenMany(cmd.access, adminsPaths)])
      : [[], []];
    const membersAt = (index: number): string[] | undefined => {
      const listing = listings[index];
      return listing?.status === 'fulfilled' ? memberNames(membersPaths[index], listing.value).sort() : undefined;
    };
    const adminsAt = (index: number, members: string[]): string[] => {
      const listing = adminListings[index];
      return listing?.status === 'fulfilled' ? memberNames(adminsPaths[index], listing.value).filter((name) => members.includes(name)).sort() : [];
    };
    // Whether the caller manages a group it is listed as an admin of: an administrator manages them all.
    const administrator = isAdmin(cmd.access);
    const caller = flags.members && !administrator ? (await accountOfUid(cmd.sys.vfs, cmd.access.uid))?.username : undefined;
    const mayManage = async (index: number, admins: string[]): Promise<boolean> => {
      if (administrator) return true;
      if (caller === undefined || !admins.includes(caller)) return false;
      const group = groups[index];
      return !('refused' in await groupManager(cmd.sys.vfs, cmd.access, group.name, join(cmd.env.GROUPS_PATH, group.name), group.node.attrs.gid));
    };

    if (cmd.json) {
      const featured = await moduleFeatureGroups(cmd.sys.vfs);
      const homes = await Promise.all(groups.map((g) => cmd.sys.vfs.exists(cmd.access, groupHomePath(g.name), { follow: false })));
      const result = await Promise.all(groups.map(async (g, index) => {
        const role = groupRole(g.name, g.node.attrs.gid);
        const members = membersAt(index);
        const admins = members ? adminsAt(index, members) : undefined;
        return {
          groupname: g.name,
          gid: g.node.attrs.gid,
          title: g.node.attrs.title,
          description: g.node.attrs.description,
          ...(role ? { role } : {}),
          ...(isPrivateGroup(g.node) ? { private: true as const } : {}),
          ...(isFeatureGroup(g.name, role, featured) ? { feature: true as const } : {}),
          ...(members ? { members } : {}),
          ...(admins ? { admins } : {}),
          ...(flags.members ? { mayManage: await mayManage(index, admins ?? []) } : {}),
          home: homes[index],
        } satisfies GroupEntry;
      }));
      await cmd.writeJSON(result);
    } else {
      for (const [index, group] of groups.entries()) {
        const members = flags.members ? `\t${membersAt(index)?.join(',') ?? ''}` : '';
        await cmd.write(`${group.name}\t${group.node.attrs.gid}\t${group.node.attrs.title || ''}${members}\n`);
      }
    }

    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await cmd.writeError(`group list: ${message}\n`);
    return 1;
  }
};

groupList.spec = {
  name: 'group-list',
  effect: 'read' as const,
  description: "List the groups; as JSON with each one's description, built-in role and whether it has a home",
  args: [],
  flags: [
    {
      name: 'members',
      type: 'bool' as const,
      description:
        "also list the usernames linked into each group and its admins, where the caller may see them (a primary group's users are not linked), and whether the caller may change who is in it",
    },
  ],
};
