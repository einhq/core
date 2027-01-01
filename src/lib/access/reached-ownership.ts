/**
 * Who a node is shared with once the folders on the way to it have had their say: the node's own
 * mode and access list name who it is meant for, and a folder closed to them keeps them out all the
 * same. For showing who sees a node; what may be done with it is `verifyAccess`'s to answer.
 */

import { dirname } from '@std/path';
import type { NodeOwnership } from '../api/ids.ts';
import type { Ownership } from '../mode/mod.ts';
import type { NodeVFS } from '../../vfs/node-vfs.ts';
import { ADMIN_ACCESS, ADMIN_UID, GUEST_GID, isLinkUid, USERS_GID } from './constants.ts';
import { hidesBelow, passes, REACH_EVERYONE, reachAny, type ReachFormula, reachThrough } from './reach.ts';
import type { Access } from './types.ts';
import { isAdmin, nodeOwnership } from './verify-access.ts';

/** What of a VFS the ways to a node are read with. */
type ReachVFS = Pick<NodeVFS, 'get' | 'resolveIdPaths'>;

const READ = 4;

type Entry = { mode: number; uid?: number; gid?: number };

const keyOf = ({ uid, gid }: Entry): string => `${uid ?? ''}:${gid ?? ''}`;

/** `entries` with one for each grantee, who has what any of them gives. */
const merged = (entries: Entry[]): Entry[] => {
  const byGrantee = new Map<string, Entry>();
  for (const entry of entries) {
    const key = keyOf(entry);
    byGrantee.set(key, { ...entry, mode: entry.mode | (byGrantee.get(key)?.mode ?? 0) });
  }
  return [...byGrantee.values()];
};

/** `ownership` with `mode` and the access list `entries`: itself, when that is what it has. */
const withAcl = (ownership: NodeOwnership, mode: number, entries: Entry[]): NodeOwnership => {
  const acl = merged(entries);
  if (mode === ownership.mode && JSON.stringify(acl) === JSON.stringify(merged(ownership.acl ?? []))) return ownership;
  const { acl: _, ...rest } = ownership;
  return { ...rest, mode, ...(acl.length ? { acl } : {}) };
};

/** `ownership` as far as a folder that lets only `through` pass leaves it. */
const narrowedBy = (ownership: NodeOwnership, through: string[]): NodeOwnership => {
  const ids = (kind: string) => through.filter((grantee) => grantee.startsWith(`${kind}:`)).map((grantee) => Number(grantee.slice(2)));
  const owners = ids('u');
  const users = owners.filter((uid) => uid !== ownership.uid && uid !== ADMIN_UID);
  const links = ids('a');
  const gids = ids('g');
  // An account's own group, whose gid is its uid, says no more than the account does.
  const groups = gids.filter((gid) => gid !== GUEST_GID && gid !== ownership.uid && !owners.includes(gid));
  const everyAccount = gids.includes(USERS_GID);

  const toUsers = (mode: number): Entry[] => users.map((uid) => ({ uid, mode }));
  // What every account is given is left to those the folder names.
  const toThrough = (mode: number): Entry[] => (mode & READ) === 0 ? [] : [...groups.map((gid) => ({ gid, mode })), ...toUsers(mode)];
  const keepsGroup = (gid: number): boolean => gids.includes(gid) || (gid !== GUEST_GID && groups.length > 0);
  const toGroup = (gid: number, mode: number): Entry[] => {
    if (gids.includes(gid)) return [{ gid, mode }];
    if (gid === USERS_GID) return toThrough(mode);
    if (gid === GUEST_GID) return [];
    return keepsGroup(gid) ? [{ gid, mode }] : toUsers(mode);
  };

  const groupBits = (ownership.mode >> 3) & 7;
  const keepsOwnGroup = ownership.gid === USERS_GID ? everyAccount : keepsGroup(ownership.gid);
  const entries = (ownership.acl ?? []).flatMap((entry): Entry[] => {
    if (entry.gid !== undefined) return toGroup(entry.gid, entry.mode);
    if (entry.uid === undefined || entry.uid === ownership.uid) return [entry];
    if (isLinkUid(entry.uid)) return links.includes(entry.uid) ? [entry] : [];
    return users.includes(entry.uid) || groups.length > 0 ? [entry] : [];
  });
  // The other bits reach every account and no visitor, so they stay where every account passes.
  return withAcl(ownership, ownership.mode & ~((keepsOwnGroup ? 0 : 0o070) | (everyAccount ? 0 : 0o007)), [
    ...entries,
    ...(keepsOwnGroup ? [] : toGroup(ownership.gid, groupBits)),
    ...(everyAccount ? [] : toThrough(ownership.mode & 7)),
  ]);
};

/**
 * `ownership` as far as `reach`, who gets to the node, leaves it. Group memberships are not looked
 * up, so where a folder and the node name different groups, or a group and an account, it may name
 * one who does not get there; it never leaves out one who does. An administrator, who gets
 * everywhere, is not named for it. The very `ownership` is returned when no folder keeps anyone out.
 */
export const narrowToReach = (ownership: NodeOwnership, reach: ReachFormula): NodeOwnership => {
  const ways = reach.map((term) => term.filter((set) => !(set.length === 1 && set[0] === 'h')).reduce(narrowedBy, ownership));
  if (ways.length === 0) return withAcl(ownership, ownership.mode & ~0o077, []);
  return withAcl(ownership, ways.reduce((mode, way) => mode | way.mode, 0), ways.flatMap((way) => way.acl ?? []));
};

/**
 * Who gets to the node `access` found at `path`, along any of its paths: every one for its owner and
 * an administrator, and those `access` may follow for anyone else, who is not to learn from it of a
 * folder closed to them. A node in a trash has no other path than `path`.
 */
export const reachOf = async (vfs: ReachVFS, access: Access, node: { id: string; props: Ownership }, path: string): Promise<ReachFormula> => {
  const knowsAll = isAdmin(access) || access.uid === node.props.uid;
  const found = (await vfs.resolveIdPaths(knowsAll ? ADMIN_ACCESS : access, [node.id])).get(node.id) ?? [];
  const paths = found.length > 0 ? found : [path];
  return reachAny(
    await Promise.all(paths.map(async (each) => {
      const above: string[] = [];
      for (let at = each; at !== '/';) above.unshift(at = dirname(at));
      const folders = await Promise.all(above.map((folder) => vfs.get(ADMIN_ACCESS, folder)));
      return folders.reduce((reach, { props }) => reachThrough(reach, passes(props), hidesBelow(props)), REACH_EVERYONE);
    })),
  );
};

/** Who the node `access` found at `path` is shared with, as far as the folders it is in let them get to it (`narrowToReach`, `reachOf`). */
export const reachedOwnership = async (vfs: ReachVFS, access: Access, node: { id: string; props: Ownership }, path: string): Promise<NodeOwnership> =>
  narrowToReach(nodeOwnership(node), await reachOf(vfs, access, node, path));
