import { basename, resolve } from '@std/path';
import { parseArgs } from '../../../../../lib/args/mod.ts';
import { ADMIN_UID, isAdmin, isLinkUid, isPinned, isVisitor, resolveDefaultOwnership, USERS_GID, verifyAccess } from '../../../../../lib/access/mod.ts';
import { accountNamed, displayRefusal } from '../../../../../lib/auth/display-account.ts';
import { groupRole, isFeatureGroup } from '../../../../../lib/auth/roles.ts';
import { guestMayBrowse } from '../../../../../lib/config/mod.ts';
import { accessPreset, isDefaultAccess, isPrivateMediaMode, levelFromMode, MaskACL, MaskGroup, MaskOther, MaskOwner } from '../../../../../lib/mode/mod.ts';
import { moduleFeatureGroups } from '../../../../../modules/audience.ts';
import type { Command } from '../../../command.ts';
import type { CmdReturn } from '../../../types.ts';
import { effectiveAccess, readDirectory } from './effective.ts';
import { allLinks, describeLink, titleOf, userNames } from './links.ts';
import { pinnedBelow } from './pinned.ts';
import { type AccessException, type AccessGrant, type AccessInfo, EXCEPTIONS_SHOWN, type ShareLink } from '../../../../../lib/api/access.ts';

/**
 * The nodes below `path` that have their own access and the caller can read: the first
 * `EXCEPTIONS_SHOWN` found, and how many there are. Private media names its private group, among
 * `privateGroups` by gid.
 */
const exceptionsBelow = async (cmd: Command, path: string, privateGroups: Map<number, string>): Promise<{ shown: AccessException[]; count: number }> => {
  const shown: AccessException[] = [];
  let count = 0;
  for await (const hit of pinnedBelow(cmd.sys.vfs, cmd.access, path)) {
    count++;
    if (shown.length < EXCEPTIONS_SHOWN) {
      const privateIn = isPrivateMediaMode(hit.node.props.mode) ? privateGroups.get(hit.node.props.gid) : undefined;
      shown.push({ path: hit.absPath, type: hit.node.type, name: basename(hit.absPath), preset: accessPreset(hit.node.props), ...(privateIn ? { privateIn } : {}) });
    }
  }
  shown.sort((a, b) => a.path.localeCompare(b.path));
  return { shown, count };
};

export const accessInfo = async (cmd: Command): CmdReturn => {
  const flags = parseArgs(cmd.args, { boolean: ['L'] });
  const path = resolve(cmd.cwd, flags._[0] as string || '.');
  const resolveOpts = { readlink: flags.L };

  // Who has access names people and groups, which a visitor who has not signed in — one sent a
  // share link among them — has no business learning.
  if (isVisitor(cmd.access)) {
    await cmd.writeError(`access-info: ${path}: sign in to see who has access\n`);
    return 1;
  }

  try {
    const node = await cmd.sys.vfs.get(cmd.access, path, resolveOpts);
    const { groups, users } = await readDirectory(cmd.sys.vfs, cmd.access, cmd.env.GROUPS_PATH, cmd.env.USERS_PATH);
    const canInspectGroupMembers = isAdmin(cmd.access);

    // Resolved against the node's owner rather than the caller: "Default" has
    // to mean the same thing to everyone looking at the same node, and an
    // unset owner setting means "whoever made it".
    const defaults = await resolveDefaultOwnership(cmd, { uid: node.props.uid, gid: node.props.gid, gids: [] });

    const owner = users.find((user) => user.uid === node.props.uid);
    // How many of a group's admins edit the node through a grant of `mask` bits that lets the group only view it.
    const adminsThrough = (group: { admins: string[] } | undefined, mode: number, mask: typeof MaskGroup | typeof MaskACL) =>
      group && group.admins.length > 0 && node.props.uid !== ADMIN_UID && levelFromMode(mode, mask) === 'view' ? { admins: group.admins.length } : {};
    const primary = groups.find((group) => group.gid === node.props.gid);
    const canEdit = verifyAccess(cmd.access, node.props, 'w');

    const names = await userNames(cmd.sys.vfs, cmd.env.USERS_PATH);
    const links: ShareLink[] = (await Promise.all(
      (await allLinks(cmd))
        .filter((entry) => entry.node.attrs.target === node.id)
        .map((entry) => describeLink(cmd.sys.vfs, entry.name, entry.node.attrs, path, canEdit, names)),
    )).sort((a, b) => b.createdAt - a.createdAt);

    // Whom a link the caller makes may show the node as: their own account, or for an
    // administrator any account a link may show things as.
    const displayAccounts: AccessInfo['displayAccounts'] = [];
    if (canEdit) {
      for (const user of users) {
        if (user.uid !== cmd.access.uid && !isAdmin(cmd.access)) continue;
        const account = await accountNamed(cmd.sys.vfs, user.username);
        if (!account || await displayRefusal(cmd.sys.vfs, account)) continue;
        displayAccounts.push({
          uid: user.uid,
          username: user.username,
          ...(user.title ? { title: user.title } : {}),
          ...(user.uid === cmd.access.uid ? { you: true } : {}),
          everyone: user.gids.includes(USERS_GID),
        });
      }
    }

    const featured = canEdit ? await moduleFeatureGroups(cmd.sys.vfs) : new Set<string>();
    const privateGroups = new Map(groups.filter((group) => group.private).map((group) => [group.gid, group.title ?? group.groupname]));
    const exceptions = await exceptionsBelow(cmd, path, privateGroups);

    const grants: AccessGrant[] = [];

    // The node's own group first: it is the one grant that is not an ACL entry,
    // and the one the dialog badges as primary. Emitted even when no group node
    // carries that gid — the bits still grant whatever they grant, and a dialog
    // that omitted the row would quietly clear them on the next save.
    const primaryName = primary?.groupname ?? String(node.props.gid);
    grants.push({
      kind: 'group',
      id: node.props.gid,
      name: primaryName,
      title: primary?.title,
      level: levelFromMode(node.props.mode, MaskGroup),
      source: 'primary',
      members: primary?.members.length,
      ...adminsThrough(primary, node.props.mode, MaskGroup),
      role: groupRole(primaryName, node.props.gid),
      ...(primary?.private ? { private: true as const } : {}),
    });

    // Link entries are not grants to anyone the dialog lists: `links` answers for them.
    for (const entry of node.props.acl ?? []) {
      if (isLinkUid(entry.uid)) continue;
      const level = levelFromMode(entry.mode, MaskACL);

      if (entry.gid !== undefined) {
        const group = groups.find((candidate) => candidate.gid === entry.gid);
        const name = group?.groupname ?? String(entry.gid);
        grants.push({
          kind: 'group',
          id: entry.gid,
          name,
          title: group?.title,
          level,
          source: 'acl',
          members: group?.members.length,
          ...adminsThrough(group, entry.mode, MaskACL),
          role: groupRole(name, entry.gid),
          ...(group?.private ? { private: true as const } : {}),
        });
      }

      if (entry.uid !== undefined) {
        const user = users.find((candidate) => candidate.uid === entry.uid);
        grants.push({
          kind: 'user',
          id: entry.uid,
          name: user?.username ?? String(entry.uid),
          title: user?.title,
          path: user?.path,
          ...(user?.personPath ? { personPath: user.personPath } : {}),
          level,
          source: 'acl',
        });
      }
    }

    const info: AccessInfo = {
      path,
      type: node.type,
      title: titleOf(node, path),
      owner: {
        uid: node.props.uid,
        username: owner?.username,
        title: owner?.title,
        path: owner?.path,
        ...(owner?.personPath ? { personPath: owner.personPath } : {}),
        level: levelFromMode(node.props.mode, MaskOwner),
      },
      group: { gid: node.props.gid, groupname: primary?.groupname },
      mode: node.props.mode,
      canEdit,
      preset: accessPreset(node.props),
      everyone: levelFromMode(node.props.mode, MaskOther),
      pinned: isPinned(node),
      grants,
      default: { ...defaults, active: isDefaultAccess(node.props, defaults) },
      // Group memberships and the corresponding effective-person list reveal
      // who belongs to what group. The dialog needs neither for non-admins.
      effective: canInspectGroupMembers ? effectiveAccess(users, node.props, groups) : [],
      // Whom the dialog can add: only for someone who may add anybody.
      groups: !canEdit ? [] : groups.map((group) => ({
        groupname: group.groupname,
        gid: group.gid,
        title: group.title,
        members: group.members.length,
        role: groupRole(group.groupname, group.gid),
        ...(group.private ? { private: true as const } : {}),
        ...(isFeatureGroup(group.groupname, groupRole(group.groupname, group.gid), featured) ? { feature: true as const } : {}),
        ...(group.admins.length > 0
          ? {
            admins: group.admins.map((username) => {
              const title = users.find((user) => user.username === username)?.title;
              return { username, ...(title ? { title } : {}) };
            }),
          }
          : {}),
      })),
      users: !canEdit ? [] : users.filter((user) => !user.inactive).map((user) => ({
        path: user.path,
        ...(user.personPath ? { personPath: user.personPath } : {}),
        username: user.username,
        uid: user.uid,
        title: user.title,
        ...(canInspectGroupMembers ? { gids: user.gids, admin: user.uid === ADMIN_UID } : {}),
      })),
      guestBrowsing: await guestMayBrowse(cmd.sys.vfs),
      links,
      displayAccounts,
      exceptions: exceptions.shown,
      exceptionCount: exceptions.count,
    };

    if (cmd.json) {
      await cmd.writeJSON(info);
    } else {
      await cmd.writeYAML(info);
    }

    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await cmd.writeError(`access-info: ${path}: ${message}\n`);
    return 1;
  }
};

accessInfo.spec = {
  name: 'access-info',
  effect: 'read' as const,
  description: 'Show who has access to a node, and through what',
  args: [
    {
      name: 'path',
      type: 'path' as const,
      description: 'path to node',
    },
  ],
  flags: [
    { name: 'L', type: 'bool' as const, description: 'do not follow symbolic links' },
  ],
};
