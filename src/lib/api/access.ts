import type { GroupId, UserId } from './ids.ts';
import type { GroupRole } from './users.ts';

export type AccessInfo = {
  path: string;
  type: string;
  /** What a page calls the node: its title, its name, or the last part of its path. */
  title: string;
  /** `personPath`: the person the account is, whose picture stands for it, as for `users`. */
  owner: { uid: UserId; username?: string; title?: string; path?: string; personPath?: string; level: GrantLevel };
  /** The node's own group, whether or not a group node still carries that gid. */
  group: { gid: GroupId; groupname?: string };
  mode: number;
  /**
   * Whether the caller may change any of this. Answered here with the real
   * `verifyAccess` rather than re-derived in the browser, so an access-list
   * grant — which the client-side `canWrite` cannot see — still opens the
   * dialog for editing.
   */
  canEdit: boolean;
  preset: AccessPreset;
  everyone: GrantLevel;
  pinned: boolean;
  grants: AccessGrant[];
  /**
   * The system default, resolved against the node's owner, and whether this node is
   * already on it. Sent with the rest so the dialog can offer "Default" without
   * a second round trip.
   */
  default: { mode: number; uid: UserId; gid: GroupId; ownerName?: string; groupName?: string; active: boolean };
  effective: EffectiveEntry[];
  /**
   * Every group and active user, so the dialog can offer what is not listed yet; empty for a caller who may not change it.
   * A user's `personPath` is the person the account is, from its `person` link, whose picture stands for it.
   */
  groups: {
    groupname: string;
    gid: GroupId;
    title?: string;
    members: number;
    role?: GroupRole;
    /** A private group, whose members see what it grants only while they have it on (`group-use`). */
    private?: true;
    /** A feature group (`ssh`, `sudo`, one a module is kept to), which the dialog offers last. */
    feature?: true;
    /**
     * Its admins, as far as the caller may list its members: they edit what the group may only
     * view, unless the administrator owns it. Absent when it has none.
     */
    admins?: { username: string; title?: string }[];
  }[];
  users: { username: string; uid: UserId; title?: string; path: string; personPath?: string; gids?: GroupId[]; admin?: boolean }[];
  /**
   * Whether visitors who have not signed in browse the archive (`CFG_GUEST_BROWSING`): then
   * "everyone" reaches them too, and the dialog has to say so.
   */
  guestBrowsing: boolean;
  /** The share links that open this node; their tokens only for a caller who may change it. */
  links: ShareLink[];
  /**
   * The accounts a link the caller makes may show this node as (`share-link create --as`): the
   * caller's own when a link may show things as it, and for an administrator every such account.
   * Empty for a caller who may not change the node.
   */
  displayAccounts: {
    uid: UserId;
    username: string;
    title?: string;
    you?: boolean;
    /** Whether it is in the everyone group, and so reads what is shared with every account. */
    everyone: boolean;
  }[];
  /**
   * Nodes below this one that have their own access (`access-set --pin`), so a change made here
   * does not reach them — the first `EXCEPTIONS_SHOWN` the caller can read, of `exceptionCount`.
   */
  exceptions: AccessException[];
  exceptionCount: number;
};

/** How many of a node's exceptions `access-info` lists. */
export const EXCEPTIONS_SHOWN = 50;

/** A node below the one asked about that has its own access. */
export type AccessException = {
  path: string;
  type: string;
  name: string;
  /** Its own sharing, in the dialog's three states. */
  preset: AccessPreset;
  /** Private media (EIN-2040): the title, or the name, of the private group it is in, seen only while that group is on. */
  privateIn?: string;
};

/** A share link, as `share-link` and `access-info` answer about it. */
export type ShareLink = {
  id: string;
  /** The node it opens, where it is now. */
  path: string;
  /** What `/s/<token>` carries; given only to a caller who may change the node. */
  token?: string;
  createdBy: { uid: UserId; name?: string };
  createdAt: number;
  /** Epoch ms after which it opens nothing; absent when it does not expire. */
  expiresAt?: number;
  /** How many times it was opened, and when last. */
  opened: number;
  lastOpenedAt?: number;
  /**
   * The account the link shows things as (`--as`): whoever opens it reads what that account
   * reads. `refusal` says why it opens nothing any more: the account is gone, disabled, or in a
   * group whose members a link never shows things as.
   */
  as?: { uid: UserId; name?: string; refusal?: string };
  /** The page it opens (`--page`), in place of the one its node's type or folder has. */
  page?: string;
  /** Whether its visitors may also connect to the socket nodes under what it opens (`--sockets`). */
  sockets?: true;
};

/** What `share-link create` answers: the new link, and how far through the node it reached. */
export type ShareLinkCreated = {
  link: ShareLink;
  /** Nodes the link opens, the named one included. */
  updated: number;
  /** Nodes left out with everything below them, because they have their own access. */
  pinned: number;
  /** Nodes left out because the creator may not change them. */
  failed: number;
};

/** What `share-link open` answers: the node the link opens, for the page that shows it. */
export type ShareLinkOpened = {
  id: string;
  path: string;
  type: string;
  title: string;
  expiresAt?: number;
  /** The page it opens (`--page`), in place of the one its node's type or folder has. */
  route?: string;
};

/** A link the session holds, as `user-whoami` lists it: what it opens. */
export type HeldShareLink = {
  id: string;
  path: string;
  type: string;
  title: string;
  expiresAt?: number;
  /**
   * The page it opens: a page ticket's session's, which opens a page rather than a node (`path` is
   * then the page's too), or a share link's made with `--page`.
   */
  route?: string;
};

/**
 * What one grantee may do, in the terms an access dialog talks in.
 *
 * The whole point is that `rwx` triples do not survive contact with an end
 * user: the three states below are the only ones a sharing UI ever needs, and
 * naming them here keeps the mapping to mode bits in one place instead of
 * spread over every caller that builds a mode.
 */
export type GrantLevel = 'none' | 'view' | 'edit';

/**
 * How wide a node's access is, in the three states an access dialog offers.
 *
 * Derived from the bits rather than stored: there is no fourth source of truth
 * to keep in step, and a node changed from the shell reports the same preset
 * the dialog would have set.
 */
export type AccessPreset = 'private' | 'shared' | 'everyone';

/** One person's standing with a node, and what grants it. */
export type EffectiveEntry = {
  /** User node carrying the person's optional cover photo. */
  path: string;
  username: string;
  title?: string;
  level: GrantLevel;
  /**
   * Which rule granted it, in the order `verifyAccess` checks them; `group-admin` is an admin of
   * `viaGroup` editing what that group may only read.
   */
  via: 'admin' | 'owner' | 'group' | 'everyone' | 'direct' | 'group-admin';
  /** The group whose membership carried it, when `via` names one. */
  viaGroup?: string;
  /**
   * The private group the person has this level through: they have it only while they have that
   * group on (`group-use`), and less, or nothing, while it is off, as it is at sign-in.
   */
  whileOn?: string;
};

/** One editable row in the access dialog. */
export type AccessGrant = {
  kind: 'group' | 'user';
  /** gid or uid — what `access-set` names the grantee by. */
  id: GroupId | UserId;
  name: string;
  title?: string;
  /** User node carrying the grantee's optional cover photo. */
  path?: string;
  /** Users only: the person the account is, whose picture stands for it before the user node's. */
  personPath?: string;
  level: GrantLevel;
  /**
   * `primary` is the node's own group, written through the mode bits; `acl` is
   * an entry in the access control list. The dialog has to keep them apart
   * because only one node can have a primary group.
   */
  source: 'primary' | 'acl';
  /** Groups only: how many people the grant reaches. */
  members?: number;
  /**
   * Groups only: how many of the group's admins edit the node through this grant, which lets the
   * group view it; absent when none do, when the whole group edits, or when the administrator owns
   * the node.
   */
  admins?: number;
  /** Groups only: which group made at boot it is — `everyone` is every signed-in person's. */
  role?: GroupRole;
  /** Groups only: a private group, whose members see what it grants only while they have it on (`group-use`). */
  private?: true;
};

/** What one `access-set` did, over every path it was given. */
export type AccessSetResult = {
  ok: true;
  /** Nodes written, the named ones included. */
  updated: number;
  /** Nodes left alone, with everything below them, because they have their own access (`--pin`). */
  pinned: number;
  /** Nodes not descended into because something else is mounted there. */
  skipped: number;
  /** Nodes that could not be written, a named one included. */
  failed: number;
  /** The first of those refusals, each with its reason. */
  failures: { path: string; message: string }[];
};

/** One node a caller is judged differently for by its stored reach and by walking its paths. */
export type ReachMismatch = { id: string; path: string; uid: UserId; byReach: boolean; byPath: boolean };

/**
 * `reach-check`: a sample of nodes, each judged for every account and share link both by stored
 * reach and by walking its paths, and the ids reach names that no account, link or group holds.
 */
export type ReachCheck = {
  sampled: number;
  callers: number;
  mismatches: ReachMismatch[];
  unknown: { uids: UserId[]; gids: GroupId[] };
};
