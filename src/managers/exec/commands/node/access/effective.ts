import { join } from '@std/path';
import { ADMIN_ACCESS, ADMIN_GID, ADMIN_UID, groupAdminGrant, GUEST_GID, verifyAccess } from '../../../../../lib/access/mod.ts';
import { groupMembership, sessionGids } from '../../../../../lib/auth/member-gids.ts';
import type { Access, AccessLevel } from '../../../../../lib/access/mod.ts';
import { MaskACL, MaskGroup, MaskOther, MaskOwner } from '../../../../../lib/mode/mod.ts';
import type { GrantLevel, GroupId, Ownership, UserId } from '../../../../../lib/mode/mod.ts';
import { checkMode } from '../../../../../lib/mode/mod.ts';
import type { NodeChildEntry, NodeVFS } from '../../../../../vfs/mod.ts';
import { type GroupAttrs, isGroupNode, isPrivateGroup } from '../../../../../vfs/types/group.ts';
import { isUserNode, type UserAttrs } from '../../../../../vfs/types/user.ts';
import type { EffectiveEntry } from '../../../../../lib/api/access.ts';

type GroupSummary = {
  groupname: string;
  gid: GroupId;
  title?: string;
  description?: string;
  /** Members, so a row can say how many people a grant reaches. */
  members: string[];
  /** The members who are its admins, and edit what it may read. */
  admins: string[];
  /** A private group: off in its members' sign-ins until they turn it on (`group-use`). */
  private: boolean;
};

type UserSummary = {
  /** Absolute path of the user node, used to resolve its cover photo. */
  path: string;
  /** The person the account is, from its `person` link, whose picture stands for it; it may no longer exist. */
  personPath?: string;
  username: string;
  uid: UserId;
  title?: string;
  inactive: boolean;
  /** The account's `gid` attr — what a session takes as its primary gid. */
  gid: GroupId;
  /** Every gid this user's session would carry, in the order login builds them. */
  gids: GroupId[];
  /** The gids among `gids` the user is an admin of, as its session would carry them. */
  adminGids: GroupId[];
  /** The private groups the user is in, off in `gids` at sign-in, and those of them it is an admin of. */
  privateGids: GroupId[];
  privateAdminGids: GroupId[];
};

/** The whole user/group graph, read in one pass. */
type Directory = {
  groups: GroupSummary[];
  users: UserSummary[];
};

/**
 * Read every group, its membership, and every user — in G+1 listings. A group's
 * members are the accounts its membership links make members (`memberNames`),
 * by the rule sign-in counts them by.
 *
 * The per-user counterpart, `userAccess`, costs one full scan of the
 * groups per user, which is what login pays for a single person and what a
 * sharing preview over the whole user list must not.
 *
 * `gids` is assembled the way `Shell.login` assembles it (`sessionGids`), and `adminGids` and
 * `privateGids` the way `userAccess` does, private groups off: `USERS_GID`
 * unless the account is taken out of everyone, the account's `gid` attr, then the
 * memberships — never the user node's ownership group, which says who may edit
 * the account, not what it signs in with. That is not a nicety — a preview built from anything else
 * would disagree with what the server goes on to enforce, and agreeing with it
 * is the only reason the preview is worth showing.
 */
export const readDirectory = async (
  vfs: NodeVFS,
  access: Access,
  groupsPath: string,
  usersPath: string,
): Promise<Directory> => {
  let groupEntries: NodeChildEntry<GroupAttrs>[];
  try {
    groupEntries = (await vfs.children<GroupAttrs>(access, groupsPath)).filter((entry) => isGroupNode(entry.node));
  } catch {
    groupEntries = [];
  }

  // A membership directory that is missing, or not readable from here, holds nobody.
  const groups: GroupSummary[] = await Promise.all(groupEntries.map(async (entry) => ({
    groupname: entry.name,
    gid: entry.node.attrs.gid,
    title: entry.node.attrs.title,
    description: entry.node.attrs.description,
    private: isPrivateGroup(entry.node),
    ...await groupMembership(vfs, access, join(groupsPath, entry.name)),
  })));

  let userEntries: NodeChildEntry<UserAttrs>[];
  try {
    userEntries = (await vfs.children<UserAttrs>(access, usersPath)).filter((entry) => isUserNode(entry.node));
  } catch {
    userEntries = [];
  }

  // Read as the administrator: the link is the account's, and where it points opens nothing — the
  // picture is still read with the caller's own access.
  const personPaths = await Promise.all(
    userEntries.map((entry) =>
      vfs.get(ADMIN_ACCESS, join(usersPath, entry.name, 'person'), { follow: false }).then((link) => link.props.softlink || undefined, () => undefined)
    ),
  );

  const users: UserSummary[] = userEntries.map((entry, i) => {
    const memberOf = groups.filter((group) => group.members.includes(entry.name));
    const privately = memberOf.filter((group) => group.private && group.gid !== entry.node.attrs.gid);
    const gids = sessionGids(entry.node.attrs, memberOf.filter((group) => !privately.includes(group)).map((group) => group.gid));
    return {
      path: join(usersPath, entry.name),
      ...(personPaths[i] ? { personPath: personPaths[i] } : {}),
      username: entry.name,
      uid: entry.node.attrs.uid,
      title: entry.node.attrs.name,
      inactive: entry.node.attrs.inactive === true,
      gid: entry.node.attrs.gid,
      gids,
      adminGids: groups
        .filter((group) => group.admins.includes(entry.name) && gids.includes(group.gid) && group.gid !== ADMIN_GID && group.gid !== GUEST_GID)
        .map((group) => group.gid),
      privateGids: privately.map((group) => group.gid),
      privateAdminGids: privately.filter((group) => group.admins.includes(entry.name)).map((group) => group.gid),
    };
  });

  return { groups, users };
};

/** A user's session as `UserSummary` describes it, with the private groups in `on` turned on. */
const sessionOf = (user: UserSummary, on: GroupId[]): Access => ({
  uid: user.uid,
  gid: user.gid,
  gids: [...user.gids, ...on],
  adminGids: [...user.adminGids, ...user.privateAdminGids.filter((gid) => on.includes(gid))],
});

/**
 * The access `access`, one user's session, is granted, and the rule that grants it.
 *
 * `groupGid` is returned rather than a name so the caller can label the row; a
 * grant through an access-list entry names *that* group, not whichever one the
 * node happens to belong to.
 */
const grantFor = (
  user: UserSummary,
  access: Access,
  ownership: Ownership,
): (EffectiveEntry & { groupGid?: GroupId }) | null => {
  if (!verifyAccess(access, ownership, 'r')) {
    return null;
  }

  const level: GrantLevel = verifyAccess(access, ownership, 'w') ? 'edit' : 'view';
  const base = { path: user.path, username: user.username, title: user.title, level };

  // Explain the level being shown, not merely the read that got the user onto
  // the list: someone who reads through the node's group but writes through an
  // access-list entry is listed as "Can edit", and naming the reading group
  // would be the wrong reason for it.
  const probe: AccessLevel = level === 'edit' ? 'w' : 'r';

  // Otherwise the same order `verifyAccess` checks in, so the reason shown is
  // the rule that actually applied.
  if (user.uid === ADMIN_UID) {
    return { ...base, via: 'admin' };
  }

  if (ownership.uid === user.uid && checkMode(ownership.mode, probe, MaskOwner)) {
    return { ...base, via: 'owner' };
  }

  if (access.gids.includes(ownership.gid) && checkMode(ownership.mode, probe, MaskGroup)) {
    return { ...base, via: 'group', groupGid: ownership.gid };
  }

  if (checkMode(ownership.mode, probe, MaskOther)) {
    return { ...base, via: 'everyone' };
  }

  const entries = ownership.acl ?? [];

  if (entries.some((ac) => ac.uid !== undefined && ac.uid === user.uid && checkMode(ac.mode, probe, MaskACL))) {
    return { ...base, via: 'direct' };
  }

  const viaEntry = entries.find((ac) => ac.gid !== undefined && access.gids.includes(ac.gid) && checkMode(ac.mode, probe, MaskACL));
  if (viaEntry) {
    return { ...base, via: 'group', groupGid: viaEntry.gid };
  }

  const adminOf = probe === 'w' ? groupAdminGrant(access, ownership) : undefined;
  if (adminOf !== undefined) {
    return { ...base, via: 'group-admin', groupGid: adminOf };
  }

  // Unreachable while this mirrors `verifyAccess`: one of the rules above must
  // have granted `probe`, or the level would not have been read off it.
  return { ...base, via: 'group' };
};

/**
 * The most one user's session may be granted, with every private group of theirs on, and the rule
 * that grants it. When that is more than it is granted with them off, as at sign-in, `whileOnGid`
 * names the private group it takes.
 */
const effectiveFor = (
  user: UserSummary,
  ownership: Ownership,
): (EffectiveEntry & { groupGid?: GroupId; whileOnGid?: GroupId }) | null => {
  const off = grantFor(user, sessionOf(user, []), ownership);
  if (user.privateGids.length === 0 || off?.level === 'edit') return off;
  const on = grantFor(user, sessionOf(user, user.privateGids), ownership);
  if (!on || on.level === off?.level) return off;
  const whileOnGid = on.groupGid !== undefined && user.privateGids.includes(on.groupGid)
    ? on.groupGid
    : user.privateGids.find((gid) => grantFor(user, sessionOf(user, [gid]), ownership)?.level === on.level);
  return { ...on, ...(whileOnGid !== undefined ? { whileOnGid } : {}) };
};

/**
 * Everyone who can reach the node, most access first.
 *
 * Built by running the real `verifyAccess` over each user's session identity
 * rather than by re-deriving the rules here, so the list cannot drift from what
 * the server enforces — which is the only thing that makes it worth showing.
 */
export const effectiveAccess = (users: UserSummary[], ownership: Ownership, groups: GroupSummary[]): EffectiveEntry[] => {
  const order: Record<EffectiveEntry['via'], number> = { admin: 0, owner: 1, direct: 2, group: 3, 'group-admin': 4, everyone: 5 };
  const groupName = new Map(groups.map((group) => [group.gid, group.groupname]));

  return users
    .map((user) => {
      const entry = effectiveFor(user, ownership);
      if (!entry) return null;

      const { groupGid, whileOnGid, ...rest } = entry;
      return {
        ...rest,
        ...(groupGid !== undefined ? { viaGroup: groupName.get(groupGid) ?? String(groupGid) } : {}),
        ...(whileOnGid !== undefined ? { whileOn: groupName.get(whileOnGid) ?? String(whileOnGid) } : {}),
      };
    })
    .filter((entry): entry is EffectiveEntry => entry !== null)
    .sort((a, b) =>
      (a.level === b.level ? 0 : a.level === 'edit' ? -1 : 1) ||
      order[a.via] - order[b.via] ||
      a.username.localeCompare(b.username)
    );
};
