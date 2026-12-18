/**
 * Private groups (`GroupAttrs.private`, EIN-2040): off in every sign-in until a member turns one on
 * with their password (`group-use`). An access names the private groups its account is in as
 * `privateGids`; those turned on are in its `gids` too. What is here changes an access accordingly,
 * and keeps what a session reads only through a private group, node sockets and responses, so
 * turning it off ends them.
 */

import type { Access } from '../access/types.ts';
import type { GroupId } from '../mode/types.ts';

/** The private groups turned on in `access`. */
export const privateGidsOn = (access: Access): GroupId[] => (access.privateGids ?? []).filter((gid) => access.gids.includes(gid));

/** `access` with the private group `gid` on: in `gids`, and in `adminGids` when the account is its `admin`. */
export const withPrivateGroupOn = (access: Access, gid: GroupId, admin: boolean): Access => {
  const adminGids = admin ? [...new Set([...access.adminGids ?? [], gid])] : access.adminGids;
  return {
    ...access,
    gids: [...new Set([...access.gids, gid])],
    privateGids: [...new Set([...access.privateGids ?? [], gid])],
    ...(adminGids?.length ? { adminGids } : {}),
  };
};

/**
 * `access` with the private group `gid` off: out of `gids` and `adminGids`. With `left` the account
 * is no longer in it, and it leaves `privateGids` too.
 */
export const withPrivateGroupOff = (access: Access, gid: GroupId, left = false): Access => {
  const { adminGids: _, privateGids: __, ...rest } = access;
  const adminGids = access.adminGids?.filter((each) => each !== gid);
  const privateGids = left ? access.privateGids?.filter((each) => each !== gid) : access.privateGids;
  return {
    ...rest,
    gids: access.gids.filter((each) => each !== gid),
    ...(adminGids?.length ? { adminGids } : {}),
    ...(privateGids?.length ? { privateGids } : {}),
  };
};

/** `access` with every private group off. */
export const withPrivateGroupsOff = (access: Access): Access => privateGidsOn(access).reduce((each, gid) => withPrivateGroupOff(each, gid), access);

/** What a session reads only through private groups it has on: ended with `end` when one of `gids` is turned off in it. */
type Hold = { gids: readonly GroupId[]; end: (reason: string) => void };

const holds = new Map<string, Set<Hold>>();

/** Why a hold ends. */
const PRIVATE_GROUP_OFF = 'a private group was turned off';

/**
 * Keep something the session at `sessionPath` reads only through the private groups `gids`, which
 * were on when it started — a node socket, a download, a stream — so that `end` stops it when one of
 * them is turned off in that session or the session signs out. Returns what lets it go, once it has
 * ended by itself.
 */
export const holdThroughPrivateGroups = (sessionPath: string, gids: readonly GroupId[], end: (reason: string) => void): () => void => {
  const hold: Hold = { gids, end };
  const held = holds.get(sessionPath) ?? new Set();
  held.add(hold);
  holds.set(sessionPath, held);
  return () => {
    held.delete(hold);
    if (held.size === 0 && holds.get(sessionPath) === held) holds.delete(sessionPath);
  };
};

/**
 * `holdThroughPrivateGroups` as an `AbortSignal`, for a response body: aborted, with
 * `PRIVATE_GROUP_OFF` as its reason, when the hold ends. `release` lets the hold go.
 */
export const privateGroupsSignal = (sessionPath: string, gids: readonly GroupId[]): { signal: AbortSignal; release: () => void } => {
  const controller = new AbortController();
  const release = holdThroughPrivateGroups(sessionPath, gids, (reason) => controller.abort(new Error(reason)));
  return { signal: controller.signal, release };
};

/**
 * End what the session at `sessionPath` holds through the private group `gid`, or through any when
 * `gid` is not given. Returns how many.
 */
export const endPrivateGroupHolds = (sessionPath: string, gid?: GroupId): number => {
  let ended = 0;
  for (const hold of [...holds.get(sessionPath) ?? []]) {
    if (gid !== undefined && !hold.gids.includes(gid)) continue;
    hold.end(PRIVATE_GROUP_OFF);
    ended++;
  }
  return ended;
};
