import { join, resolve } from '@std/path';
import { ADMIN_ACCESS, ADMIN_GID, ADMIN_GROUPNAME, ADMIN_UID, GUEST_GID, GUEST_UID, isLinkUid, USERS_GID } from '../access/constants.ts';
import type { Access } from '../access/types.ts';
import { isAdmin } from '../access/verify-access.ts';
import type { GroupId } from '../mode/types.ts';
import { GROUPS_PATH, USERS_PATH } from '../paths.ts';
import { NodeError, NodeNotFoundError } from '../../vfs/errors.ts';
import type { ModuleVFS } from '../../vfs/node-vfs.ts';
import type { Node } from '../../vfs/node.ts';
import type { NodeChildEntry } from '../../vfs/types.ts';
import { type GroupAttrs, isGroupNode } from '../../vfs/types/group.ts';
import { NODE_TYPE_SOFTLINK } from '../../vfs/types/softlink.ts';
import { isUserNode, type UserAttrs } from '../../vfs/types/user.ts';

/**
 * Whether `node`, linked as `name` in the group membership directory `membersPath`
 * (`<group>/users`), makes the account `name` a member: it is a softlink to that account's own
 * user node, `<USERS_PATH>/<name>`, as `group-add-member` makes it. Anything else there makes
 * nobody a member, whatever it is named.
 */
export const isMembership = (membersPath: string, name: string, node: Node): boolean =>
  node.type === NODE_TYPE_SOFTLINK && node.props.softlink !== undefined &&
  resolve(membersPath, node.props.softlink) === join(USERS_PATH, name);

/** The accounts a listing of the group membership directory `membersPath` makes members (`isMembership`). */
export const memberNames = (membersPath: string, listing: NodeChildEntry[]): string[] =>
  listing.filter((entry) => isMembership(membersPath, entry.name, entry.node)).map((entry) => entry.name);

/** The folder under a group whose links make accounts its members. */
export const MEMBERS_DIR = 'users';

/**
 * The folder under a group whose links make its members its admins, by the same rule as `users`
 * (`isMembership`). A link there to someone who is not a member makes nobody an admin.
 */
export const ADMINS_DIR = 'admins';

/** A group's members and, among them, its admins, as `access` may list them; none of what it may not. */
export const groupMembership = async (vfs: ModuleVFS, access: Access, groupPath: string): Promise<{ members: string[]; admins: string[] }> => {
  const listed = async (dir: string): Promise<string[]> => {
    const path = join(groupPath, dir);
    try {
      return memberNames(path, await vfs.children(access, path));
    } catch {
      return [];
    }
  };
  const members = await listed(MEMBERS_DIR);
  const admins = members.length === 0 ? [] : await listed(ADMINS_DIR);
  return { members, admins: admins.filter((name) => members.includes(name)) };
};

/**
 * Whether the account `username`, whose user node is `userNode`, belongs to the group `groupname`
 * now, by the rule sign-in counts memberships by: it is the account's primary group, or the
 * group's membership directory makes it a member. No such group has no members. Throws when that
 * cannot be read, for a caller that refuses members and must not take a failure for "not one".
 */
export const membershipOf = async (vfs: ModuleVFS, access: Access, groupname: string, username: string, userNode: Node<UserAttrs>): Promise<boolean> => {
  const groupPath = join(GROUPS_PATH, groupname);
  try {
    const group = await vfs.get<GroupAttrs>(access, groupPath);
    if (!isGroupNode(group)) return false;
    if (userNode.attrs.gid === group.attrs.gid) return true;
    const membersPath = join(groupPath, MEMBERS_DIR);
    return isMembership(membersPath, username, await vfs.get(access, join(membersPath, username), { readlink: true }));
  } catch (error) {
    if (error instanceof NodeNotFoundError) return false;
    throw error;
  }
};

/**
 * `membershipOf`, with false when it cannot be read, for a caller that gives members something: a
 * membership that cannot be confirmed gives nothing.
 */
export const isMemberOf = (vfs: ModuleVFS, access: Access, groupname: string, username: string, userNode: Node<UserAttrs>): Promise<boolean> =>
  membershipOf(vfs, access, groupname, username, userNode).catch(() => false);

/**
 * `error`, thrown again unless it is the tree's own answer that something is not there or not for the
 * reader: a store that failed says nothing of who is a member.
 */
const unlessAnswered = (error: unknown): void => {
  if (!(error instanceof NodeError)) throw error;
};

/**
 * The gids of every group under `GROUPS_PATH` whose membership directory makes `username` a
 * member, and of those the ones it is an admin of. Groups `access` may not list, and nodes there that are not groups, are
 * skipped. Throws when the store fails, rather than answer with fewer groups than there are.
 */
export const memberGidsOf = async (
  vfs: ModuleVFS,
  access: Access,
  username: string,
): Promise<{ gids: GroupId[]; adminGids: GroupId[] }> => {
  const gids: GroupId[] = [];
  const adminGids: GroupId[] = [];

  let groups;
  try {
    groups = await vfs.children<GroupAttrs>(access, GROUPS_PATH);
  } catch (error) {
    unlessAnswered(error);
    return { gids, adminGids };
  }

  for (const group of groups) {
    if (!isGroupNode(group.node)) continue;
    const groupPath = join(GROUPS_PATH, group.name);
    const membersPath = join(groupPath, MEMBERS_DIR);
    try {
      if (!memberNames(membersPath, await vfs.children(access, membersPath)).includes(username)) continue;
    } catch (error) {
      unlessAnswered(error);
      continue; // group has no users directory or is not accessible
    }
    gids.push(group.node.attrs.gid);
    const adminsPath = join(groupPath, ADMINS_DIR);
    try {
      if (memberNames(adminsPath, await vfs.children(access, adminsPath)).includes(username)) adminGids.push(group.node.attrs.gid);
    } catch (error) {
      unlessAnswered(error);
      // a group nobody was ever made an admin of has no admins directory
    }
  }

  return { gids, adminGids };
};

/**
 * The gids a session of the account carries, from its primary group and the groups it is linked
 * into: those, and `USERS_GID` unless the account is taken out of everyone (`everyone: false`),
 * which also drops a membership link into `users`. The primary group counts whatever.
 */
export const sessionGids = (attrs: UserAttrs, memberGids: GroupId[]): GroupId[] => {
  const everyone = attrs.everyone !== false;
  return [...new Set([...(everyone ? [USERS_GID] : []), attrs.gid, ...memberGids.filter((gid) => everyone || gid !== USERS_GID)])];
};

/**
 * The access a signed-in session of `username` carries, whichever way it
 * signed in (the shell's `login`, SSH, SFTP). `userNode` is the account's own,
 * the user node at `<USERS_PATH>/<username>`.
 *
 * The primary group is the account's `gid` attr, which is what makes
 * `user set-primary-group` mean anything and what nodes created with an
 * explicit `gid: access.gid` get. `gids` holds it, `USERS_GID`, which every
 * signed-in person carries unless taken out of everyone (`sessionGids`), and every group the user is linked into,
 * so group ownership and group ACL entries take effect — `verifyAccess`
 * consults `gids`, never `gid`. This is only as correct as the gid on the
 * account. See ein/core#270. `adminGids` holds the groups among them the account is an admin of
 * (EIN-2038), never `admin` or `guest`. It never sees hidden nodes (`seesHidden`): the account
 * shows them with its password (`hidden on`).
 */
export const userAccess = async (
  vfs: ModuleVFS,
  access: Access,
  username: string,
  userNode: Node<UserAttrs>,
): Promise<Access> => {
  const member = await memberGidsOf(vfs, access, username);
  const gids = sessionGids(userNode.attrs, member.gids);
  const adminGids = member.adminGids.filter((gid) => gids.includes(gid) && gid !== ADMIN_GID && gid !== GUEST_GID);
  return {
    uid: userNode.attrs.uid,
    gid: userNode.attrs.gid,
    gids,
    ...(adminGids.length > 0 ? { adminGids } : {}),
  };
};

/**
 * The access `username` would sign in with (`userAccess`), read from the account's user node at
 * `<USERS_PATH>/<username>` with `access`. For work done on someone's behalf — a service sorting
 * their inbox — that must see only what they could see: nothing hidden.
 */
export const accessOfUser = async (vfs: ModuleVFS, access: Access, username: string): Promise<Access> => {
  const userNode = await vfs.get(access, join(USERS_PATH, username));
  if (!isUserNode(userNode)) throw new Error(`not a user: ${username}`);
  return await userAccess(vfs, access, username, userNode);
};

/**
 * The gid of the group `name`, undefined when there is no such group. Looked up as the
 * administrator: a group's members need not be able to read `/etc/groups`.
 */
export const groupGid = async (vfs: ModuleVFS, name: string): Promise<number | undefined> => {
  try {
    const node = await vfs.get(ADMIN_ACCESS, join(GROUPS_PATH, name));
    return isGroupNode(node) ? node.attrs.gid : undefined;
  } catch (error) {
    if (error instanceof NodeNotFoundError) return undefined;
    throw error;
  }
};

/**
 * Whether `access` is in the group `gid`; an administrator is in `admin` whatever the gids say. An
 * access that shows things as a group (`Access.showAs`) is in that group alone, as the group sees
 * things: another group's entries are not for it, and its home is out of the shown group's reach.
 */
const inGroup = (access: Access, name: string, gid: number): boolean =>
  access.showAs !== undefined ? gid === access.showAs : access.gids.includes(gid) || (name === ADMIN_GROUPNAME && isAdmin(access));

/**
 * The entries of `dir` named after a group `access` is in, by name: what a directory of per-group
 * entries (`/groups`, `/etc/bashrc.d`) holds for whoever `access` is. `dir` is listed as the
 * administrator, since the guest and a share link may not list `/groups`, and only the caller's own
 * groups are answered: for an access shown as a group, that group alone.
 */
export const groupEntriesFor = async (vfs: ModuleVFS, access: Access, dir: string): Promise<string[]> => {
  let names: string[];
  try {
    names = (await vfs.children(ADMIN_ACCESS, dir)).map((child) => child.name).sort();
  } catch (error) {
    if (error instanceof NodeNotFoundError) return [];
    throw error;
  }
  const groups: string[] = [];
  for (const name of names) {
    const gid = await groupGid(vfs, name);
    if (gid !== undefined && inGroup(access, name, gid)) groups.push(name);
  }
  return groups;
};

/** The active account with `uid`, by name, and its user node; undefined when none has it. */
const activeAccount = async (vfs: ModuleVFS, uid: number): Promise<{ name: string; node: Node<UserAttrs> } | undefined> => {
  const users = await vfs.children<UserAttrs>(ADMIN_ACCESS, USERS_PATH).catch(() => []);
  const entry = users.find((candidate) => isUserNode(candidate.node) && candidate.node.attrs.uid === uid);
  return entry && !entry.node.attrs.inactive ? { name: entry.name, node: entry.node } : undefined;
};

/**
 * The access the account with `uid` signs in with (`userAccess`), or undefined when no active
 * account has it. For work done as a node's owner without their session: a tracker posting to their
 * track.
 */
export const accessOfUid = async (vfs: ModuleVFS, uid: number): Promise<Access | undefined> => {
  if (uid === ADMIN_ACCESS.uid) return { ...ADMIN_ACCESS, gids: [...ADMIN_ACCESS.gids] };
  const account = await activeAccount(vfs, uid);
  return account && await userAccess(vfs, ADMIN_ACCESS, account.name, account.node);
};

/**
 * `access`, taken from an account's sign-in, with only the groups and admin roles among its own that
 * the account still has; undefined when no active account has its uid. The administrator, the guest
 * and a share link's own principal are in no group they can be taken out of, and stay as they are.
 * Only the groups `access` has are asked about, so it costs a few lookups however many there are.
 */
export const withGroupsOfNow = async (vfs: ModuleVFS, access: Access): Promise<Access | undefined> => {
  if (access.uid === ADMIN_UID || access.uid === GUEST_UID || isLinkUid(access.uid)) return access;
  const account = await activeAccount(vfs, access.uid);
  if (!account) return undefined;
  const { adminGids = [], ...rest } = access;

  const linked = async (group: string, dir: string): Promise<boolean> => {
    const path = join(GROUPS_PATH, group, dir);
    const link = await vfs.get(ADMIN_ACCESS, join(path, account.name), { readlink: true }).catch((error) => {
      if (error instanceof NodeNotFoundError) return undefined;
      throw error;
    });
    return link !== undefined && isMembership(path, account.name, link);
  };
  const groups = (await vfs.children<GroupAttrs>(ADMIN_ACCESS, GROUPS_PATH)).filter(({ node }) => isGroupNode(node) && access.gids.includes(node.attrs.gid));
  const linkedInto = async (dir: string, among: GroupId[]): Promise<GroupId[]> => {
    const asked = groups.filter(({ node }) => among.includes(node.attrs.gid));
    const links = await Promise.all(asked.map(({ name }) => linked(name, dir)));
    return asked.filter((_, at) => links[at]).map(({ node }) => node.attrs.gid);
  };

  const [members, admins] = await Promise.all([linkedInto(MEMBERS_DIR, access.gids), linkedInto(ADMINS_DIR, adminGids)]);
  const now = sessionGids(account.node.attrs, members);
  const gids = access.gids.filter((gid) => now.includes(gid));
  const stillAdmin = adminGids.filter((gid) => gids.includes(gid) && admins.includes(gid));
  return { ...rest, gids, ...(stillAdmin.length > 0 ? { adminGids: stillAdmin } : {}) };
};
