/**
 * The access dialog's vocabulary: access levels read from and written to mode bits, the edits the
 * dialog makes to a draft, and the commands a draft becomes. The server is the authority —
 * `access-info` reports what it read and `access-set` decides what is written; this only has to be
 * right enough to draw the dialog and build the command it sends.
 */

import { countOf } from './count-of.ts';
import { shq as quote } from './shquote.ts';
import type { AccessGrant, AccessInfo, GrantLevel, NodeOwnership } from '@ein/api';
export type { AccessGrant, GrantLevel } from '@ein/api';

const READ = 4;
const WRITE = 2;
const EXEC = 1;

/** The group every account belongs to (`USERS_GID` in core): everyone signed in. */
const USERS_GID = 1002;

/** The guest's group (`GUEST_GID` in core): a grant to it is a grant to visitors who are not signed in. */
const GUEST_GID = 1001;

/** Where share links' principals' uids start (`LINK_UID_BASE` in core): an entry naming one is a link's. */
const LINK_UID_BASE = 0x40000000;

const isLinkEntry = (entry: { uid?: number }): boolean => entry.uid !== undefined && entry.uid >= LINK_UID_BASE;

/** Whether a grant is the one to visitors, which the dialog shows as its own row. */
const isVisitorsGrant = (grant: Pick<AccessGrant, 'kind' | 'id'>): boolean => grant.kind === 'group' && grant.id === GUEST_GID;

/**
 * The groups the reader is likely to share with, by title: those they are in, short of the
 * built-in ones, feature groups, and the group an account has to itself, whose gid is its uid.
 */
export const yourGroups = (groups: AccessInfo['groups'], you: { uid: number; gids: number[] } | null): AccessInfo['groups'] => {
  if (!you) return [];
  const seen = new Set<number>();
  return groups
    .filter((group) => {
      if (group.role || group.feature || group.gid === you.uid || !you.gids.includes(group.gid) || seen.has(group.gid)) return false;
      seen.add(group.gid);
      return true;
    })
    .sort((a, b) => (a.title ?? a.groupname).localeCompare(b.title ?? b.groupname));
};

/** Bit shifts for the group and everyone classes of the mode. */
const GROUP = 3;
const OTHER = 0;

/** The `rwx` string `access-set` takes for an ACL entry. */
const levelToPerms = (level: GrantLevel): string => (level === 'edit' ? 'rwx' : level === 'view' ? 'rx' : '');

const levelFromBits = (bits: number): GrantLevel => (bits & WRITE ? 'edit' : bits & READ ? 'view' : 'none');

const bitsFromLevel = (level: GrantLevel): number => {
  // Execute rides along with read: a directory granted read alone cannot be
  // traversed, so the grant would do nothing.
  if (level === 'edit') return READ | WRITE | EXEC;
  if (level === 'view') return READ | EXEC;
  return 0;
};

export const levelAt = (mode: number, shift: number): GrantLevel => levelFromBits((mode >> shift) & 7);

/** Replace one class's bits, leaving the other two alone. */
export const withLevelAt = (mode: number, shift: number, level: GrantLevel): number => (mode & ~(7 << shift)) | (bitsFromLevel(level) << shift);

export const groupLevel = (mode: number): GrantLevel => levelAt(mode, GROUP);
export const everyoneLevel = (mode: number): GrantLevel => levelAt(mode, OTHER);

export const withGroupLevel = (mode: number, level: GrantLevel): number => withLevelAt(mode, GROUP, level);
export const withEveryoneLevel = (mode: number, level: GrantLevel): number => withLevelAt(mode, OTHER, level);

/** What the dialog holds while it is open, before Save turns it into a command. */
export type ShareDraft = {
  mode: number;
  grants: AccessGrant[];
  /** Give the node the configured default owner and group, which the Default preset sets when they differ from its own. */
  defaultOwner?: boolean;
  /**
   * Hide the node (`HIDDEN_BIT`), or show it again, with what it holds; left out, the save leaves
   * every node's hidden bit as it is. Only its owner or an administrator changes it.
   */
  hide?: boolean;
};

/**
 * A grant's identity in a draft: whom it names and where it is written. The node's own group is in
 * the mode bits and every other grant in the access list, and the same group can be in both.
 */
export const grantKey = (grant: Pick<AccessGrant, 'kind' | 'source' | 'id'>): string => `${grant.kind}:${grant.source}:${grant.id}`;

/** The grants that give a person or group anything, as the dialog lists them; visitors have a row of their own. */
export const listedGrants = (draft: ShareDraft): AccessGrant[] => draft.grants.filter((grant) => grant.level !== 'none' && !isVisitorsGrant(grant));

/** Change one grant's level. */
const withGrantLevel = (draft: ShareDraft, key: string, level: GrantLevel): ShareDraft => ({
  ...draft,
  grants: draft.grants.map((grant) => (grantKey(grant) === key ? { ...grant, level } : grant)),
});

/**
 * Take a grant away. The node's own group stays in the draft with no access — its bits are what is
 * written, so dropping it would leave them as they were — while an access-list entry goes.
 */
export const withoutGrant = (draft: ShareDraft, key: string): ShareDraft => ({
  ...draft,
  grants: draft.grants.flatMap((grant) => (grantKey(grant) !== key ? [grant] : grant.source === 'primary' ? [{ ...grant, level: 'none' as const }] : [])),
});

/**
 * Give someone access: the node's own group through its bits, when that is the group added, and
 * anyone else through an access-list entry, replacing one they have.
 */
export const withGrant = (draft: ShareDraft, grant: Omit<AccessGrant, 'source'>): ShareDraft => {
  const primary = draft.grants.find((each) => each.source === 'primary');
  if (grant.kind === 'group' && primary?.id === grant.id) return withGrantLevel(draft, grantKey(primary), grant.level);

  const entry: AccessGrant = { ...grant, source: 'acl' };
  const key = grantKey(entry);
  return draft.grants.some((each) => grantKey(each) === key)
    ? { ...draft, grants: draft.grants.map((each) => (grantKey(each) === key ? entry : each)) }
    : { ...draft, grants: [...draft.grants, entry] };
};

/** The administrator's uid (`ADMIN_UID` in core): a group's admins never edit what it owns. */
const ADMIN_UID = 0;

/**
 * Who edits through a group's grant beyond what it says: the group's admins, where it lets the
 * group view and the administrator does not own the node (`ownerUid`, unknown for several nodes), or
 * owns it and the stored grant counts them all the same, as in a mount.
 * Their names from `groups` as `access-info` lists them, or, where it lists none, how many the stored
 * grant counts; undefined when nobody does.
 */
export const adminsWhoEdit = (
  grant: Pick<AccessGrant, 'kind' | 'id' | 'level' | 'admins'>,
  groups: Pick<AccessInfo, 'groups'>['groups'],
  ownerUid?: number,
): { names: string[] } | { count: number } | undefined => {
  if (grant.kind !== 'group' || grant.level !== 'view' || (ownerUid === ADMIN_UID && !grant.admins)) return undefined;
  const admins = groups.find((group) => group.gid === grant.id)?.admins ?? [];
  if (admins.length > 0) return { names: admins.map((admin) => admin.title ?? admin.username) };
  return grant.admins ? { count: grant.admins } : undefined;
};

/** How many admins a row names before it counts the rest. */
const NAMED_ADMINS = 3;

/** `Its admin Anna Andersson can edit`, `Its admins Anna, Bo and 2 more can edit`, `Its 3 admins can edit`. */
export const adminsEditText = (admins: { names: string[] } | { count: number }): string => {
  if ('count' in admins) return admins.count === 1 ? 'Its admin can edit' : `Its ${admins.count} admins can edit`;
  const { names } = admins;
  const shown = names.length > NAMED_ADMINS ? [...names.slice(0, NAMED_ADMINS - 1), `${names.length - NAMED_ADMINS + 1} more`] : names;
  const list = shown.length === 1 ? shown[0] : `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
  return `${names.length === 1 ? 'Its admin' : 'Its admins'} ${list} can edit`;
};

const LEVEL_ORDER: GrantLevel[] = ['none', 'view', 'edit'];

const higher = (a: GrantLevel, b: GrantLevel): GrantLevel => (LEVEL_ORDER.indexOf(a) >= LEVEL_ORDER.indexOf(b) ? a : b);

/** Give the Users group, everyone with an account, access; `groups` as `access-info` lists them. */
const withUsers = (draft: ShareDraft, groups: AccessInfo['groups'], level: GrantLevel): ShareDraft => {
  const users = groups.find((group) => group.gid === USERS_GID);
  return withGrant(draft, {
    kind: 'group',
    id: USERS_GID,
    name: users?.groupname ?? String(USERS_GID),
    ...(users?.title ? { title: users.title } : {}),
    ...(users ? { members: users.members } : {}),
    role: 'everyone',
    level,
  });
};

/**
 * The draft a dialog opens on: what is stored, with whatever the other bits give shown as the
 * Users group's grant. The other bits are the system's, and on content they reach the accounts,
 * which the Users group does too; a save writes it there and leaves the other bits empty.
 */
export const openingDraft = (info: Pick<AccessInfo, 'mode' | 'grants' | 'groups'>): ShareDraft => {
  const stored = { mode: info.mode, grants: info.grants };
  const others = everyoneLevel(info.mode);
  if (others === 'none') return stored;

  const cleared = { ...stored, mode: withEveryoneLevel(info.mode, 'none') };
  const held = info.grants.find((grant) => grant.kind === 'group' && grant.id === USERS_GID && grant.level !== 'none');
  if (held) return withGrantLevel(cleared, grantKey(held), higher(held.level, others));

  return withUsers(cleared, info.groups, others);
};

/** Whether visitors who are not signed in may see it: a grant to the guest's group. */
export const visitorsSee = (draft: ShareDraft): boolean => draft.grants.some((grant) => isVisitorsGrant(grant) && grant.level !== 'none');

/** Let visitors see it, or take that away. Never write: the guest writes nothing. */
export const withVisitors = (draft: ShareDraft, sees: boolean, groupname = 'guest'): ShareDraft => {
  const others = draft.grants.filter((grant) => !isVisitorsGrant(grant));
  if (!sees) return { ...draft, grants: others };
  return { ...draft, grants: [...others, { kind: 'group', id: GUEST_GID, name: groupname, role: 'guests', level: 'view', source: 'acl' }] };
};

/** `0750` — what `access-set --mode` takes. */
const octal = (mode: number): string => (mode & 0o7777).toString(8).padStart(4, '0');

/** The owner's bits of a mode. */
const OWNER_BITS = 0o700;

/**
 * Nobody but the owner: no group, person, or visitor reads it, and the owner does, even when they
 * had no bits of it. Its links are not in the draft.
 */
export const privateDraft = (draft: ShareDraft): ShareDraft => ({
  ...draft,
  mode: withEveryoneLevel((draft.mode & OWNER_BITS) === 0 ? draft.mode | OWNER_BITS : draft.mode, 'none'),
  grants: draft.grants.flatMap((grant) => (grant.source === 'primary' ? [{ ...grant, level: 'none' as const }] : [])),
});

/** Everyone with an account views it: the Users group's grant alone, so no other group, person or visitor is listed. */
export const allDraft = (draft: ShareDraft, groups: AccessInfo['groups']): ShareDraft => withUsers(privateDraft(draft), groups, 'view');

/**
 * The hidden bit (the server's `MODE_HIDDEN`, EIN-2119): a node with it is seen only by a sign-in
 * that shows hidden things (`hidden on`), whatever else grants it.
 */
export const HIDDEN_BIT = 0o10000;

/** Whether a node is hidden (`HIDDEN_BIT`), as its ownership says. */
export const isHiddenNode = (ownership: Pick<NodeOwnership, 'mode'>): boolean => (ownership.mode & HIDDEN_BIT) !== 0;

/**
 * Whether a node is private media of the account `uid`: its, and its alone — no group, everyone or
 * access-list bits — as making it private leaves it (`buildMakePrivateCommand`). Hidden or not
 * (`isHiddenNode`) is apart from it.
 */
export const isPrivateMedia = (ownership: Pick<NodeOwnership, 'mode' | 'uid' | 'acl'>, uid: number | undefined): boolean =>
  ownership.uid === uid && (ownership.mode & 0o077) === 0 && !ownership.acl?.length;

/**
 * The command that makes `paths` private: its owner's alone (`0700`, no other entries, no links),
 * kept so against changes from above. A folder or an album (`container`) is changed alone: nobody
 * else gets through it to what it holds, which keeps its own access for when it is shared again.
 * Hiding is apart from it (`buildHideCommand`).
 */
export const buildMakePrivateCommand = (paths: readonly string[], { container = false }: { container?: boolean } = {}): string =>
  ['access-set', ...paths.map(quote), '--mode', '0700', '-b', '--drop-links', '--pin', ...(container ? ['--no-recursive'] : [])].join(' ');

/** What showing a hidden folder or album again does to the hidden files in it (`AccessInfo.hiddenInside`), said before it is saved. */
export const unhideExplain = ({ shows, stays }: { shows: number; stays: number }): string => {
  const parts = [
    shows === 0
      ? 'No hidden file in it shows again with it.'
      : `${countOf(shows, 'hidden file in it shows', 'hidden files in it show')} again with it, whether hidden with it, added later or hidden by itself.`,
  ];
  if (stays === 1) parts.push('1 file stays hidden: someone else owns it, or it has its own access.');
  if (stays > 1) parts.push(`${countOf(stays, '', 'files stay')} hidden: someone else owns them, or they have their own access.`);
  return parts.join(' ');
};

/** The command that hides `paths`, or with `hide` false shows them again, each with what it holds, leaving their sharing as it is. */
export const buildHideCommand = (paths: readonly string[], hide: boolean): string => ['access-set', ...paths.map(quote), hide ? '--hide' : '--unhide'].join(' ');

/**
 * The configured default sharing (`CFG_DEFAULT_ACCESS_*`), as `access-info` resolves it for the node:
 * its bits and group, with no other grants, and its owner and group given to the node where they
 * are not already the node's.
 */
export const defaultDraft = (info: Pick<AccessInfo, 'default' | 'owner' | 'group' | 'groups'>): ShareDraft => {
  const { mode, uid, gid, groupName } = info.default;
  const group = info.groups.find((each) => each.gid === gid);
  const primary: AccessGrant = {
    kind: 'group',
    id: gid,
    name: group?.groupname ?? groupName ?? String(gid),
    ...(group?.title ? { title: group.title } : {}),
    ...(group ? { members: group.members } : {}),
    ...(group?.role ? { role: group.role } : {}),
    level: groupLevel(mode),
    source: 'primary',
  };
  const draft = openingDraft({ mode, grants: [primary], groups: info.groups });
  return uid === info.owner.uid && gid === info.group.gid ? draft : { ...draft, defaultOwner: true };
};

/** What a draft is saved with besides itself. */
export type ShareSaveOptions = {
  /** Hold the nodes against changes made further up: they have their own access. */
  pin?: boolean;
  /** Take the share links' entries off too, so no link opens them. */
  dropLinks?: boolean;
  /** Change the nodes alone, not what is below them: a private album's content has its own access. */
  noRecursive?: boolean;
};

/**
 * The single `access-set` a saved draft becomes.
 *
 * One command, not one per changed row: each recursive pass walks the whole
 * subtree, so a three-row change on a large album would otherwise cost four
 * descents to express one intent. `-b` plus the full `-m` set replaces each
 * node's user and group entries outright, which is also what makes a removed
 * row disappear rather than linger; its share links stay.
 *
 * The primary group is folded back into the mode bits here. It is the one grant
 * that is not an access-list entry, and the dialog should not have to remember
 * that while the user is clicking.
 */
export const buildShareCommand = (paths: string | readonly string[], draft: ShareDraft, opts: ShareSaveOptions = {}): string => {
  const primary = draft.grants.find((grant) => grant.source === 'primary');
  const mode = withGroupLevel(draft.mode, primary?.level ?? 'none');

  const parts = ['access-set', ...(typeof paths === 'string' ? [paths] : paths).map(quote), '--mode', octal(mode), '-b'];
  if (draft.defaultOwner) parts.push('--default-owner');
  if (opts.dropLinks) parts.push('--drop-links');
  if (opts.pin) parts.push('--pin');
  if (opts.noRecursive) parts.push('--no-recursive');
  if (draft.hide !== undefined) parts.push(draft.hide ? '--hide' : '--unhide');

  for (const grant of draft.grants) {
    if (grant.source === 'primary' || grant.level === 'none') continue;
    parts.push('-m', quote(`${grant.kind === 'group' ? 'g' : 'u'}:${grant.name}:${levelToPerms(grant.level)}`));
  }

  return parts.join(' ');
};

/** Share nodes as `reference` is — its group, bits and access list, its links among them — and let changes from above reach them again. */
export const buildReferenceCommand = (paths: readonly string[], reference: string): string =>
  ['access-set', ...paths.map(quote), '--reference', quote(reference), '--unpin'].join(' ');

/**
 * Give a folder or an album the configured default sharing (`AccessInfo.default`) — its group
 * `groupname` and its `mode`, with no other grants — alone, not what is below it, and let changes
 * from above reach it again: what making it not private gives it, its owner kept.
 */
export const buildDefaultSharingCommand = (path: string, groupname: string, mode: number): string =>
  ['access-set', quote(path), '--group', quote(groupname), '--mode', octal(mode), '-b', '--unpin', '--no-recursive'].join(' ');

/** Share every node below `reference` that has its own access as `reference` is, and let its changes reach them again. */
export const buildFollowAllCommand = (reference: string): string => ['access-set', quote(reference), '--pinned-below', '--reference', quote(reference), '--unpin'].join(' ');

/**
 * How visible a node is, in the one word a header says it in: `public` when a link opens it or
 * visitors who have not signed in see it, `restricted` when not every account does, `private` when
 * nobody but its owner does. `null` is the default — every account sees it — which needs no word.
 */
type Visibility = 'public' | 'restricted' | 'private' | null;

/** Who reads a node, as far as its visibility asks. */
type Readers = {
  /** A share link opens it. */
  link: boolean;
  /** The guest's group is granted it: visitors see it, where they may browse. */
  visitors: boolean;
  /** Every account reads it: the Users group, or the other bits, which on content reach no one else. */
  users: boolean;
  /** Any group or person reads it besides the owner. */
  anyone: boolean;
};

const visibility = ({ link, visitors, users, anyone }: Readers, guestBrowsing: boolean): Visibility => {
  if (link || (visitors && guestBrowsing)) return 'public';
  if (users) return null;
  return anyone ? 'restricted' : 'private';
};

/** A node's visibility, read off its ownership as a listing carries it. */
export const ownershipVisibility = (ownership: NodeOwnership, guestBrowsing: boolean): Visibility => {
  const acl = ownership.acl ?? [];
  const reads = acl.filter((entry) => !isLinkEntry(entry) && (entry.mode & READ) !== 0);
  const groupReads = groupLevel(ownership.mode) !== 'none';
  return visibility({
    link: acl.some(isLinkEntry),
    visitors: reads.some((entry) => entry.gid === GUEST_GID),
    users: everyoneLevel(ownership.mode) !== 'none' || (groupReads && ownership.gid === USERS_GID) || reads.some((entry) => entry.gid === USERS_GID),
    anyone: groupReads || reads.length > 0,
  }, guestBrowsing);
};

/**
 * What the access dialog says of a node in a folder that keeps out someone its own access lets in
 * (`AccessInfo.reached`); undefined when none does.
 */
export const closedFolderNote = ({ reached }: Pick<AccessInfo, 'reached'>, guestBrowsing: boolean): string | undefined => {
  if (!reached) return undefined;
  return ownershipVisibility(reached, guestBrowsing) === 'private'
    ? 'It is in a folder only its owner can open, so nobody else sees it there, whoever is given access here.'
    : 'It is in a folder not everyone can open, so some of those given access here may not see it there.';
};

/** Who a node is shared with beyond the default: groups and people, each with what they may do. */
export type Audience = {
  groups: { gid: number; level: GrantLevel }[];
  people: { uid: number; level: GrantLevel }[];
};

/**
 * The groups and people a node is shared with, as a header names them: the access list's groups and
 * people, and the node's own group when it is not its owner's primary group, which is where
 * everything the owner makes starts. The Users and visitors groups and share links are not named
 * here (see `ownershipVisibility`). `primaryGidOf` is the owner's primary group, when it is known.
 */
export const ownershipAudience = (ownership: NodeOwnership, primaryGidOf: (uid: number) => number | undefined): Audience => {
  const groups: Audience['groups'] = [];
  const people: Audience['people'] = [];
  const named = (gid: number) => gid !== USERS_GID && gid !== GUEST_GID;

  const groupBits = groupLevel(ownership.mode);
  if (groupBits !== 'none' && named(ownership.gid) && ownership.gid !== primaryGidOf(ownership.uid)) groups.push({ gid: ownership.gid, level: groupBits });

  for (const entry of ownership.acl ?? []) {
    const level = levelFromBits(entry.mode);
    if (level === 'none' || isLinkEntry(entry)) continue;
    if (entry.gid !== undefined) {
      if (named(entry.gid) && !groups.some((group) => group.gid === entry.gid)) groups.push({ gid: entry.gid, level });
    } else if (entry.uid !== undefined && entry.uid !== ownership.uid) {
      people.push({ uid: entry.uid, level });
    }
  }
  return { groups, people };
};

/** `3 other groups`: what a viewer is told of groups it may not name (the server names a group only to its members). */
export const otherGroups = (count: number): string => `${count} other ${count === 1 ? 'group' : 'groups'}`;

/**
 * An audience in a chip's few words: the first `shown` of `names`, then how many more, the `hidden`
 * groups the viewer cannot name among them; with no name to give, only the hidden groups' count.
 */
export const audienceWords = (names: string[], hidden: number, shown: number): string => {
  if (names.length === 0) return hidden > 0 ? otherGroups(hidden) : '';
  const rest = names.length - Math.min(shown, names.length) + hidden;
  return names.slice(0, shown).join(', ') + (rest > 0 ? ` +${rest}` : '');
};
