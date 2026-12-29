import { checkMode, type GroupId, isHiddenMode, MaskACL, MaskGroup, MaskOther, MaskOwner, Ownership } from '../mode/mod.ts';
import { ACCESS_PINNED_ATTR, ADMIN_GID, ADMIN_UID, GUEST_ACCESS, GUEST_UID, isLinkUid } from './constants.ts';
import { Access, AccessLevel, HeldLink } from './types.ts';
import type { NodeOwnership } from '../api/ids.ts';

/**
 * Whether `access` is an administrator's: flagged as one for a call, elevated for a sign-in
 * (`user-elevate`), or the admin user itself. A signed-in admin's session carries the uid without
 * either flag, so the uid alone counts. Nothing acting through a share link is one.
 */
export const isAdmin = (access: Access): boolean =>
  access.link === undefined && access.showAs === undefined && (access.admin === true || access.elevated === true || access.uid === ADMIN_UID);

/** The uid of the part of a shown-as access that is its group alone: no account has it, so it owns nothing. */
const NO_UID = -1;

/**
 * The two accesses that must both grant what an access showing things as a group (`showAs`) reads:
 * the account itself, without its admin role or elevation, and the group alone, with no account
 * and no other group. Undefined for any other access.
 */
export const showAsParts = (access: Access): { own: Access; group: Access } | undefined => {
  if (access.showAs === undefined) return undefined;
  const { showAs, admin: _, elevated: __, adminGids: ___, ...own } = access;
  return { own, group: { uid: NO_UID, gid: showAs, gids: [showAs] } };
};

/** The access of the account `access` is, as it is when it shows nothing as a group: for what it made itself and writes on its own behalf. */
export const withoutShowAs = (access: Access): Access => {
  const { showAs: _, ...own } = access;
  return own;
};

/**
 * The access a folder's listing is judged by: `access` itself, but for one showing things as a group
 * (`showAs`) its account alone, so it lists a folder its account may list — `/archive/albums`, which
 * only lets others through — and sees in it only what both its parts may read, as each entry is judged.
 */
export const listingAccess = (access: Access): Access => access.showAs === undefined ? access : withoutShowAs(access);

/** A stored `link` value as the link it is, or undefined when it is not a well-formed one. */
const heldLink = (value: unknown): HeldLink | undefined => {
  const { id, uid, expiresAt, route } = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  if (typeof id !== 'string' || id === '') return undefined;
  return {
    id,
    ...(typeof uid === 'number' && isLinkUid(uid) ? { uid } : {}),
    ...(typeof expiresAt === 'number' && Number.isFinite(expiresAt) ? { expiresAt } : {}),
    ...(typeof route === 'string' && route.startsWith('/') ? { route } : {}),
  };
};

/**
 * An access read back from where it was stored — a session's — as the identity it may hold: uid,
 * gid, gids, the groups among them it is an admin of, whether it sees hidden nodes, whether the sign-in was elevated, the share link it acts as, the group it shows things as and the ids it acts
 * under. `admin` is granted by code for the length of a call and is never part of what a session
 * holds, so it is left behind, and neither the guest nor a link is ever elevated. A link's
 * principal is in no group; an account a link shows things as keeps its groups and the link.
 * Anything malformed — a link's uid without its link among it, a link that is there but not
 * well-formed, a group shown as that is not a number or held by no account — reads as the guest,
 * never as the account signed in.
 */
export const storedAccess = (value: unknown): Access => {
  const { uid, gid, gids, adminGids, seesHidden, showAs, elevated, sid, cause, link } = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  const guest = (): Access => ({ ...GUEST_ACCESS, gids: [...GUEST_ACCESS.gids] });
  if (typeof uid !== 'number' || typeof gid !== 'number' || !Array.isArray(gids) || !gids.every((id) => typeof id === 'number')) return guest();
  if (showAs !== undefined && (typeof showAs !== 'number' || isLinkUid(uid) || uid === GUEST_UID)) return guest();
  const attribution = { ...(typeof sid === 'string' ? { sid } : {}), ...(typeof cause === 'string' ? { cause } : {}) };
  const shown = typeof showAs === 'number' ? { showAs } : {};
  if (isLinkUid(uid)) {
    const held = heldLink(link);
    return held ? { uid, gid: uid, gids: [], link: held, ...attribution } : guest();
  }
  if (link !== undefined) {
    const held = heldLink(link);
    return held ? { uid, gid, gids: [...gids], link: held, ...shown, ...attribution } : guest();
  }
  const admins = uid === GUEST_UID || !Array.isArray(adminGids) ? [] : adminGids.filter((id) => typeof id === 'number' && gids.includes(id));
  return {
    uid,
    gid,
    gids: [...gids],
    ...(admins.length > 0 ? { adminGids: admins } : {}),
    ...(seesHidden === true && uid !== GUEST_UID ? { seesHidden: true } : {}),
    ...(elevated === true && uid !== GUEST_UID ? { elevated: true } : {}),
    ...shown,
    ...attribution,
  };
};

/**
 * Whether `access` acts through a share link whose grants count at `now`: one that has not expired,
 * and that holds neither the administrator's uid nor its group, since a link never acts as the
 * administrator.
 */
export const linkLive = (access: Access, now = Date.now()): boolean =>
  access.link !== undefined && (access.link.expiresAt === undefined || access.link.expiresAt > now) && access.uid !== ADMIN_UID && !access.gids.includes(ADMIN_GID);

/** Whether `access` is the guest: whoever reaches the server without signing in or opening a share link. */
export const isGuest = (access: Access): boolean => access.uid === GUEST_UID && access.link === undefined;

/** Whether `access` is someone who has not signed in: the guest, or whoever acts through a share link. */
export const isVisitor = (access: Access): boolean => access.uid === GUEST_UID || access.link !== undefined;

/**
 * Whether `viewer` may see what `owner` runs — its command lines (`ps`), its sessions (`who`) — and
 * signal it. An administrator sees everyone's and a member their own account's. Visitors share a
 * uid, every guest the guest's and everyone holding one share link the link's, so what a visitor
 * runs is seen only from the session that runs it, and a visitor sees no member's, not even of the
 * account a link shows things as.
 */
export const seesRunsOf = (viewer: Access, owner: Access): boolean => {
  if (isAdmin(viewer)) return true;
  if (viewer.uid !== owner.uid) return false;
  if (!isVisitor(viewer) && !isVisitor(owner)) return true;
  return viewer.sid !== undefined && viewer.sid === owner.sid;
};

/**
 * The group among `access.adminGids` through which it writes `ownership` as that group's admin:
 * the node's own group when its bits grant the group read, else the first access-list entry naming
 * one of them with read. Undefined when there is none, and always for what the administrator owns
 * — the system's folders, `/etc/groups/<group>/users` among them, grant groups read but are never
 * edited through the role — except for the groups it names itself (`Ownership.adminsWrite`), as a
 * mount does. Only write is granted: an admin is a member, and passes where the group does.
 */
export const groupAdminGrant = (access: Pick<Access, 'adminGids' | 'link'>, ownership: Ownership): GroupId | undefined => {
  const named = ownership.adminsWrite ?? [];
  const admins = ownership.uid === ADMIN_UID ? access.adminGids?.filter((gid) => named.includes(gid)) : access.adminGids;
  if (!admins?.length || access.link !== undefined) return undefined;
  if (admins.includes(ownership.gid) && checkMode(ownership.mode, 'r', MaskGroup)) return ownership.gid;
  return ownership.acl?.find((entry) => entry.gid !== undefined && admins.includes(entry.gid) && checkMode(entry.mode, 'r', MaskACL))?.gid;
};

/**
 * @description Verify that the access has the required level for the ownership.
 *
 * Someone who has not signed in never writes, whatever the mode or access list says: the guest is
 * whoever reaches the server without signing in, so a grant to it, its own home included, would be
 * a grant to anyone, and a share link is whoever has the link. What a link grants — its own
 * entries, and the owner's, group's and entries' of the account it shows things as — stops once
 * it has expired, or when it holds the administrator's uid or group (`linkLive`); the other bits,
 * which are the system's, it keeps. A group's admin also writes what the group may read
 * (`groupAdminGrant`). An access showing things as a group never writes, and reads only where both
 * its parts may (`showAsParts`). A hidden node (`MODE_HIDDEN`) grants nothing to an access that does
 * not see hidden things, an administrator's included.
 */
export const verifyAccess = (
  access: Access,
  ownership: Ownership,
  level: AccessLevel,
) => {
  const parts = showAsParts(access);
  if (parts) return level !== 'w' && [parts.own, parts.group].every((part): boolean => verifyAccess(part, ownership, level));

  if (isHiddenMode(ownership.mode) && access.seesHidden !== true) return false;

  if (isAdmin(access)) {
    return true;
  }

  if (level === 'w' && isVisitor(access)) {
    return false;
  }

  const live = access.link === undefined || linkLive(access);

  if (live && ownership.uid === access.uid && checkMode(ownership.mode, level, MaskOwner)) {
    return true;
  }

  if (live && access.gids.includes(ownership.gid) && checkMode(ownership.mode, level, MaskGroup)) {
    return true;
  }

  if (checkMode(ownership.mode, level, MaskOther)) {
    return true;
  }

  if (live && ownership.acl && ownership.acl.length > 0) {
    for (const ac of ownership.acl) {
      const validAcl = (ac.uid !== undefined && (ac.uid === access.uid || ac.uid === access.link?.uid)) ||
        (ac.gid !== undefined && access.gids.includes(ac.gid));

      if (validAcl && checkMode(ac.mode, level, MaskACL)) {
        return true;
      }
    }
  }

  return level === 'w' && groupAdminGrant(access, ownership) !== undefined;
};

/** Who may change a node, as an answer carries it for a reader to judge: the access list only when it has entries. */
export const nodeOwnership = ({ props }: { props: Ownership }): NodeOwnership => ({
  mode: props.mode,
  uid: props.uid,
  gid: props.gid,
  ...(props.acl?.length ? { acl: props.acl } : {}),
  ...(props.adminsWrite?.length ? { adminsWrite: props.adminsWrite } : {}),
});

/** True when the node holds its own access against changes made further up (`access-set --pin`). */
export const isPinned = (node: { attrs?: Record<string, unknown> }): boolean => node.attrs?.[ACCESS_PINNED_ATTR] === true;
