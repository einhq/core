import { GroupId, UserId } from '../mode/mod.ts';

/**
 * The share link an access acts as, having opened it: the link's own uid, whose access-list
 * entries let it read and pass through what it opens, until `expiresAt` (epoch ms) when there is
 * one. A link that shows things as an account (`share-link create --as`) gives the access that
 * account's uid and groups as well; the link's own `uid` is then not the access's. A page ticket's
 * session (`/__page/`) holds a link with no record, which opens the one page `route` names.
 */
export type HeldLink = {
  id: string;
  uid?: UserId;
  expiresAt?: number;
  /** The page a page ticket's session opens (`/dashboard-wall/Kitchen`), in place of a share link's node. */
  route?: string;
};

export type Access = {
  /** The session or pipeline run acting, recorded with every write it makes. */
  sid?: string;
  /** Id of the audit record of the write this access acts because of: what set a pipeline run off. */
  cause?: string;
  /**
   * Id of the decision this access acts for, recorded with every write it makes, so that all a
   * decision changed can be read and undone together. Granted by code for what a command does
   * (`Command.forDecision`): a session never holds one, and no command takes one from its caller.
   * What the caller's own shell functions do in a script such a command runs has it too.
   */
  decision?: string;
  /**
   * Whom the nodes this access creates are recorded as created by, when that is not `uid`: a
   * pipeline step creates what it derives from a node in the name of the person who made that node
   * (ein/core#318). Only an administrator's access creates in someone else's name.
   */
  creator?: UserId;
  uid: UserId;
  gid: GroupId;
  gids: GroupId[];
  /**
   * The groups among `gids` the account is an admin of, as of its sign-in: it writes what such a
   * group may read, unless the administrator owns it and does not name the group (`verifyAccess`). Absent when it is none's.
   */
  adminGids?: GroupId[];
  /**
   * Set when the access sees hidden nodes (`MODE_HIDDEN`, EIN-2119): the system's own work
   * (`ADMIN_ACCESS`), or a sign-in whose account entered its password again to show them
   * (`hidden on`). Without it a hidden node and everything under it is closed to the access,
   * whatever else grants it, an administrator's included. A visitor never has it.
   */
  seesHidden?: boolean;
  /**
   * Set when the access shows things as one of its account's groups sees them (`show-as`, EIN-2043):
   * it reads only what both that group alone — no account, no other group, no admin role — and the
   * account itself may read, and never writes or acts as an administrator. A slideshow or a cast
   * shown so leaves out whatever the group was never given, private or not.
   */
  showAs?: GroupId;
  /** An administrator's for the length of a call, granted by code; a session never holds it. */
  admin?: boolean;
  /**
   * An administrator's for as long as the sign-in lasts: a member of the `sudo` group entered
   * their password again (`user-elevate`). A session holds it, until `user-elevate --off`, a
   * sign-in or sign-out, or leaving the group takes it away.
   */
  elevated?: boolean;
  /**
   * Set when the access acts through a share link: which link, and until when. The access is the
   * link's principal (`uid` is the link's), or the account the link shows things as. Either way it
   * has not signed in, and never writes.
   */
  link?: HeldLink;
  /**
   * Set when a share link's visitor connects to a socket node through it (`share-link create
   * --sockets`): the link's id. The access is the link's creator's, as it is then; the socket's
   * listener is told the link (`SocketPeer.link`).
   */
  viaLink?: string;
  /**
   * The permission bits a node this access creates goes without, when its creator names no mode:
   * a shell's `umask`, once one is set.
   */
  umask?: number;
};

/** What a run's writes are recorded as coming from besides its account: the run, its cause, the decision it carries out, and in whose name it creates. */
export type Attribution = Pick<Access, 'sid' | 'cause' | 'decision' | 'creator'>;

export type AccessLevel = 'r' | 'w' | 'x';
