import { join } from '@std/path';
import { type Access, ADMIN_ACCESS, isVisitor, storedAccess } from '../../lib/access/mod.ts';
import { groupMembership } from '../../lib/auth/member-gids.ts';
import { endPrivateGroupHolds, withPrivateGroupOff, withPrivateGroupOn } from '../../lib/auth/private-groups.ts';
import type { GroupId } from '../../lib/mode/types.ts';
import { GROUPS_PATH, SESSIONS_PATH, USERS_PATH } from '../../lib/paths.ts';
import type { NodeVFS } from '../../vfs/mod.ts';
import type { EventSubscription } from '../../vfs/types.ts';
import { type GroupAttrs, isGroupNode, isPrivateGroup } from '../../vfs/types/group.ts';
import { NODE_TYPE_SESSION, type SessionAttrs } from '../../vfs/types/session.ts';
import { isUserNode, type UserAttrs } from '../../vfs/types/user.ts';
import type { ExecutionManager } from '../exec/execution-manager.ts';
import { createLogger } from '../logger/mod.ts';
import { openShellList, reviseShellAccess } from './shell.ts';

const logger = createLogger('private-groups');

/** A group as it is now: whether it is private, its members and its admins, by username. */
type GroupNow = { private: boolean; members: Set<string>; admins: Set<string> };

/** An access as the groups now make it, and the private groups it had on and no longer has. */
type Revised = { access: Access; lapsed: GroupId[] };

/**
 * Keep every sign-in's private groups (`GroupAttrs.private`, EIN-2040) to the groups as they are:
 * after any change under `GROUPS_PATH` — a member removed, a group made private or ordinary,
 * renamed or deleted — each open shell, session and running command is checked against them.
 * Handlers run before the write that triggered them returns, so the change is in force by then.
 * Returns the subscriptions to end on dispose.
 */
export async function watchPrivateGroups(vfs: NodeVFS, cem: ExecutionManager): Promise<EventSubscription[]> {
  if (!vfs.subscribe) return [];
  const recheck = () => revisePrivateGroups(vfs, cem).catch((error) => logger.error('checking private groups failed', { error: (error as Error).message }));
  return [await vfs.subscribe(() => ADMIN_ACCESS, recheck, { pathPrefix: GROUPS_PATH, recursive: true })];
}

/** Every group by gid, with its membership read for the private ones and for those `wanted` names. */
async function groupsNow(vfs: NodeVFS, wanted: Set<GroupId>): Promise<Map<GroupId, GroupNow>> {
  const groups = new Map<GroupId, GroupNow>();
  for (const entry of await vfs.children<GroupAttrs>(ADMIN_ACCESS, GROUPS_PATH)) {
    if (!isGroupNode(entry.node)) continue;
    const { gid } = entry.node.attrs;
    const privately = isPrivateGroup(entry.node);
    const membership = privately || wanted.has(gid) ? await groupMembership(vfs, ADMIN_ACCESS, join(GROUPS_PATH, entry.name)) : { members: [], admins: [] };
    groups.set(gid, { private: privately, members: new Set(membership.members), admins: new Set(membership.admins) });
  }
  return groups;
}

/**
 * `access` as the groups now make it, or undefined when they change nothing. A private group the
 * account has left, or that is gone, is off and no longer among its private groups; one made
 * private since it was turned on or since sign-in is off; one made ordinary again is on, as it
 * would be at sign-in. A visitor — a share link showing things as an account, a page for a screen
 * — never has a private group on, so a group made private leaves its groups.
 */
function revise(access: Access, username: string | undefined, groups: Map<GroupId, GroupNow>): Revised | undefined {
  if (isVisitor(access)) {
    const lapsed = access.gids.filter((gid) => groups.get(gid)?.private);
    return lapsed.length === 0 ? undefined : { access: { ...access, gids: access.gids.filter((gid) => !lapsed.includes(gid)) }, lapsed };
  }
  if (username === undefined) return undefined;
  let next = access;
  const lapsed: GroupId[] = [];
  const off = (gid: GroupId, left: boolean) => {
    if (next.gids.includes(gid)) lapsed.push(gid);
    next = withPrivateGroupOff(next, gid, left);
  };
  for (const gid of access.privateGids ?? []) {
    const group = groups.get(gid);
    if (!group || !group.members.has(username)) off(gid, true);
    else if (!group.private) {
      const { privateGids: _, ...rest } = withPrivateGroupOn(next, gid, group.admins.has(username));
      const privateGids = next.privateGids?.filter((each) => each !== gid);
      next = { ...rest, ...(privateGids?.length ? { privateGids } : {}) };
    }
  }
  for (const gid of access.gids) {
    const group = groups.get(gid);
    if (!group?.private || access.privateGids?.includes(gid) || gid === access.gid) continue;
    off(gid, !group.members.has(username));
    if (group.members.has(username)) next = { ...next, privateGids: [...new Set([...next.privateGids ?? [], gid])] };
  }
  return next === access ? undefined : { access: next, lapsed };
}

/**
 * Revise every open shell's and stored session's access by the groups as they are now
 * (`revise`), end the node sockets, downloads and streams a session reads only through a lapsed
 * group, and kill each command still running with a lapsed group, detached jobs included.
 */
async function revisePrivateGroups(vfs: NodeVFS, cem: ExecutionManager): Promise<void> {
  const sessions = (await vfs.children<SessionAttrs>(ADMIN_ACCESS, SESSIONS_PATH)).filter((entry) => entry.node.type === NODE_TYPE_SESSION && entry.node.attrs.access);
  const held = new Set<GroupId>([
    ...sessions.flatMap((entry) => storedAccess(entry.node.attrs.access).privateGids ?? []),
    ...openShellList().flatMap((shell) => shell.access.privateGids ?? []),
  ]);
  const groups = await groupsNow(vfs, held);
  // Nothing to do while no group is private and no sign-in holds one that was.
  if (held.size === 0 && ![...groups.values()].some((group) => group.private)) return;

  const users = await vfs.children<UserAttrs>(ADMIN_ACCESS, USERS_PATH);
  const nameOf = (uid: number) => users.find((entry) => isUserNode(entry.node) && entry.node.attrs.uid === uid)?.name;
  const lapsedOf = new Map<number, Set<GroupId>>();
  const note = (uid: number, lapsed: GroupId[]) => {
    if (lapsed.length > 0) lapsedOf.set(uid, new Set([...lapsedOf.get(uid) ?? [], ...lapsed]));
  };

  for (const entry of sessions) {
    const stored = storedAccess(entry.node.attrs.access);
    const revised = revise(stored, nameOf(stored.uid), groups);
    if (!revised) continue;
    const sessionPath = join(SESSIONS_PATH, entry.name);
    await vfs.update<SessionAttrs>(ADMIN_ACCESS, sessionPath, { attrs: { access: revised.access } });
    for (const gid of revised.lapsed) endPrivateGroupHolds(sessionPath, gid);
    note(stored.uid, revised.lapsed);
  }

  await reviseShellAccess((access) => {
    const revised = revise(access, nameOf(access.uid), groups);
    if (revised) note(access.uid, revised.lapsed);
    return revised?.access;
  });

  for (const [uid, lapsed] of lapsedOf) {
    logger.info('private groups turned off: left, made private or gone', { uid, gids: [...lapsed] });
    await cem.signalUid(uid, 'SIGKILL', { where: (access) => access.gids.some((gid) => lapsed.has(gid)) });
  }
}
