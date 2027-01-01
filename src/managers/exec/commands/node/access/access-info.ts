import { basename, resolve } from '@std/path';
import { parseArgs } from '../../../../../lib/args/mod.ts';
import {
  ADMIN_UID,
  isAdmin,
  isLinkUid,
  isPinned,
  isVisitor,
  modeUnder,
  nodeOwnership,
  REACH_EVERYONE,
  resolveDefaultOwnership,
  USERS_GID,
  verifyAccess,
} from '../../../../../lib/access/mod.ts';
import { applyAccessPreference } from '../../../../../lib/access/access-preference.ts';
import { narrowToReach, reachOf } from '../../../../../lib/access/reached-ownership.ts';
import { accountNamed, displayRefusal } from '../../../../../lib/auth/display-account.ts';
import { groupRole, isFeatureGroup } from '../../../../../lib/auth/roles.ts';
import { guestMayBrowse, readSettings } from '../../../../../lib/config/mod.ts';
import { accessPreset, isDefaultAccess, isHiddenMode, levelFromMode, MaskACL, MaskGroup, MaskOther, MaskOwner, type Ownership } from '../../../../../lib/mode/mod.ts';
import { moduleFeatureGroups } from '../../../../../modules/audience.ts';
import { isPathWithin } from '../../../../../vfs/audit.ts';
import { NODE_TYPE_DEVICE } from '../../../../../vfs/types/device.ts';
import { NODE_TYPE_FILE } from '../../../../../vfs/types/file.ts';
import { newDeviceOwnership } from '../../../../devices/ownership.ts';
import type { Command } from '../../../command.ts';
import type { CmdReturn } from '../../../types.ts';
import { effectiveAccess, readDirectory } from './effective.ts';
import { hiddenFilesIn } from './hidden-files.ts';
import { allLinks, describeLink, titleOf, userNames } from './links.ts';
import { pinnedBelow } from './pinned.ts';
import { type AccessException, type AccessGrant, type AccessInfo, EXCEPTIONS_SHOWN, type ShareLink } from '../../../../../lib/api/access.ts';
import { GROUPS_PATH, USERS_PATH } from '../../../../../lib/paths.ts';

/**
 * The nodes below `path` that have their own access and the caller can read: the first
 * `EXCEPTIONS_SHOWN` found, each hidden one marked so, how many there are, and where all of them are.
 */
const exceptionsBelow = async (cmd: Command, path: string): Promise<{ shown: AccessException[]; count: number; paths: string[] }> => {
  const shown: AccessException[] = [];
  const paths: string[] = [];
  let count = 0;
  for await (const hit of pinnedBelow(cmd.sys.vfs, cmd.access, path)) {
    count++;
    paths.push(hit.absPath);
    if (shown.length < EXCEPTIONS_SHOWN) {
      const hidden = isHiddenMode(hit.node.props.mode);
      shown.push({ path: hit.absPath, type: hit.node.type, name: basename(hit.absPath), preset: accessPreset(hit.node.props), ...(hidden ? { hidden } : {}) });
    }
  }
  shown.sort((a, b) => a.path.localeCompare(b.path));
  return { shown, count, paths };
};

/**
 * The hidden files in the hidden node at `path`: those that show again when the caller shows it again,
 * and those that stay hidden, which someone else owns, or which have their own access or lie below what has.
 */
const hiddenInside = async (cmd: Command, path: string, pinned: string[]): Promise<{ shows: number; stays: number }> => {
  const found = { shows: 0, stays: 0 };
  for await (const { absPath, node } of hiddenFilesIn(cmd.sys.vfs, cmd.access, path)) {
    const stays = (!isAdmin(cmd.access) && node.props.uid !== cmd.access.uid) || pinned.some((at) => isPathWithin(absPath, at));
    found[stays ? 'stays' : 'shows']++;
  }
  return found;
};

/** The other bits that let everyone with an account read, as the access dialog shows and stores it. */
const EVERYONE_READS = 0o005;

/**
 * What the caller's new things get: the system default, with their own preference
 * (`CFG_USER_DEFAULT_ACCESS`) applied. Private ones stay the caller's.
 */
const newDefaults = async (cmd: Command): Promise<Awaited<ReturnType<typeof resolveDefaultOwnership>>> => {
  const defaults = await resolveDefaultOwnership(cmd, cmd.access);
  const preference = (await readSettings(cmd, cmd.access)).CFG_USER_DEFAULT_ACCESS;
  const mode = applyAccessPreference(defaults.mode, preference);
  if (preference === 'private') return { mode, uid: cmd.access.uid, gid: cmd.access.gid };
  return { ...defaults, mode: preference === 'everyone' ? mode | EVERYONE_READS : mode };
};

/** The ownership a node of `type` the caller makes in a folder starts with: theirs alone, or what the folder gives it. */
const newProps = async (cmd: Command, type: string, folder: Ownership, inherit: boolean): Promise<Ownership> => {
  if (!inherit) return { uid: cmd.access.uid, gid: cmd.access.gid, mode: 0o700, acl: undefined };
  if (type === NODE_TYPE_DEVICE) return { uid: ADMIN_UID, ...(await newDeviceOwnership(cmd.sys.vfs)) };
  return { uid: cmd.access.uid, gid: folder.gid, mode: modeUnder(folder.mode), acl: folder.acl };
};

/**
 * Who has access to a node, and what a dialog that changes it offers. With `--new <type>` it is
 * about a node of that type the caller has yet to make in the named folder: theirs alone, with
 * `default` what their new things get, so its access can be chosen before it is there. With
 * `--inherit` it starts as a node simply made there does, with the folder's group and access list,
 * and a device as the devices manager makes it.
 */
export const accessInfo = async (cmd: Command): CmdReturn => {
  const flags = parseArgs(cmd.args, { boolean: ['L', 'inherit'], string: ['new'] });
  const path = resolve(cmd.cwd, flags._[0] as string || '.');
  const resolveOpts = { readlink: flags.L };

  // Who has access names people and groups, which a visitor who has not signed in — one sent a
  // share link among them — has no business learning.
  if (isVisitor(cmd.access)) {
    await cmd.writeError(`access-info: ${path}: sign in to see who has access\n`);
    return 1;
  }

  try {
    const found = await cmd.sys.vfs.get(cmd.access, path, resolveOpts);
    const isNew = flags.new !== undefined;
    if (isNew && !flags.new) throw new Error('--new takes the type of what is to be made');
    if (flags.inherit && !isNew) throw new Error('--inherit goes with --new');
    const node = isNew ? { type: String(flags.new), props: await newProps(cmd, String(flags.new), found.props, flags.inherit) } : found;
    const { groups, users } = await readDirectory(cmd.sys.vfs, cmd.access, GROUPS_PATH, USERS_PATH);
    const canInspectGroupMembers = isAdmin(cmd.access);

    // Resolved against the node's owner rather than the caller: "Default" has
    // to mean the same thing to everyone looking at the same node, and an
    // unset owner setting means "whoever made it".
    const defaults = isNew ? await newDefaults(cmd) : await resolveDefaultOwnership(cmd, { uid: node.props.uid, gid: node.props.gid, gids: [] });

    const owner = users.find((user) => user.uid === node.props.uid);
    // How many of a group's admins edit the node through a grant of `mask` bits that lets the group only view it.
    const adminsThrough = (group: { gid: number; admins: string[] } | undefined, mode: number, mask: typeof MaskGroup | typeof MaskACL) => {
      if (!group || group.admins.length === 0 || levelFromMode(mode, mask) !== 'view') return {};
      return node.props.uid !== ADMIN_UID || node.props.adminsWrite?.includes(group.gid) ? { admins: group.admins.length } : {};
    };
    const primary = groups.find((group) => group.gid === node.props.gid);
    const canEdit = verifyAccess(cmd.access, node.type === NODE_TYPE_DEVICE ? node.props : found.props, 'w');

    const names = await userNames(cmd.sys.vfs, USERS_PATH);
    const links: ShareLink[] = isNew ? [] : (await Promise.all(
      (await allLinks(cmd))
        .filter((entry) => entry.node.attrs.target === found.id)
        .map((entry) => describeLink(cmd.sys.vfs, entry.name, entry.node.attrs, path, canEdit, names)),
    )).sort((a, b) => b.createdAt - a.createdAt);

    // Whom a link the caller makes may show the node as: their own account, or for an
    // administrator any account a link may show things as.
    const displayAccounts: AccessInfo['displayAccounts'] = [];
    if (canEdit && !isNew) {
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
    const exceptions = isNew ? { shown: [], count: 0, paths: [] } : await exceptionsBelow(cmd, path);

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

    const reach = isNew ? REACH_EVERYONE : await reachOf(cmd.sys.vfs, cmd.access, found, path);
    const ownership = nodeOwnership(node);
    const reached = narrowToReach(ownership, reach);

    const info: AccessInfo = {
      path,
      type: node.type,
      title: isNew ? '' : titleOf(found, path),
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
      pinned: !isNew && isPinned(found),
      hidden: isHiddenMode(node.props.mode),
      ...(!isNew && isHiddenMode(node.props.mode) && node.type !== NODE_TYPE_FILE ? { hiddenInside: await hiddenInside(cmd, path, exceptions.paths) } : {}),
      grants,
      ...(reached === ownership ? {} : { reached }),
      default: { ...defaults, active: isDefaultAccess(node.props, defaults) },
      // Group memberships and the corresponding effective-person list reveal
      // who belongs to what group. The dialog needs neither for non-admins.
      effective: canInspectGroupMembers ? effectiveAccess(users, node.props, groups, reach) : [],
      // Whom the dialog can add: only for someone who may add anybody.
      groups: !canEdit ? [] : groups.map((group) => ({
        groupname: group.groupname,
        gid: group.gid,
        title: group.title,
        members: group.members.length,
        role: groupRole(group.groupname, group.gid),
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
    { name: 'new', type: 'string' as const, description: 'the access something new of this type would have if you made it in the folder' },
    { name: 'inherit', type: 'bool' as const, description: 'with --new: start from what the folder gives what is made in it, rather than yours alone' },
    { name: 'L', type: 'bool' as const, description: 'do not follow symbolic links' },
  ],
};
