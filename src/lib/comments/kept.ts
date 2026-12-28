/**
 * Which comments someone who has not signed in does not read: those on a node that keeps what is said of
 * it from visitors (`VISITOR_ATTRS_ATTR`), a document. They are the household's words as its note is. No
 * share link has an entry on them, and everyone else has no bits, since whoever has opened any link has
 * those: the group `users`, which everyone with an account is in, has them instead. The comments on any
 * other node, an album or a photo, are shown to whoever has its link.
 */

import { isLinkUid, USERS_GID, VISITOR_ATTRS_ATTR } from '../access/constants.ts';
import { mergeAcl, type Mode, type ModeACL } from '../mode/mod.ts';
import { NODE_TYPE_DIRECTORY } from '../../vfs/types/directory.ts';
import { NODE_TYPE_FILE } from '../../vfs/types/file.ts';

export const COMMENTS_DIR = 'comments';
export const COMMENT_MIMETYPE = 'text/markdown';

/** What of a node says whether it is a comment. */
type Commentish = { type: string; props?: { tier?: string }; attrs?: object };

/** Whether `node`, in a folder named `comments`, is a comment and not a file someone keeps in a folder of that name. */
export const isComment = ({ type, props, attrs }: Commentish): boolean =>
  type === NODE_TYPE_FILE && props?.tier === 'db' && (attrs as { mimetype?: unknown } | undefined)?.mimetype === COMMENT_MIMETYPE;

/** Whether `node` keeps what is said of it from visitors. */
export const keepsWords = (node: { attrs?: object }): boolean => ((node.attrs as Record<string, unknown> | undefined)?.[VISITOR_ATTRS_ATTR] ?? null) !== null;

/**
 * Whether no visitor reads `child`, in `parent`: the comments folder of a file that keeps what is
 * said of it, or a comment in the comments folder of a folder that does, which has the folder's list of
 * attributes itself. Such a folder is not kept, as one of that name may hold documents.
 */
export const isKeptComment = (parent: { name: string; type: string; attrs?: object }, child: Commentish & { name: string }): boolean =>
  keepsWords(parent) &&
  (parent.type === NODE_TYPE_FILE ? child.name === COMMENTS_DIR && child.type === NODE_TYPE_DIRECTORY : parent.name === COMMENTS_DIR && isComment(child));

/** `acl` without the share links' entries. */
export const withoutLinks = (acl: readonly ModeACL[]): ModeACL[] => acl.filter((entry) => !isLinkUid(entry.uid));

/** Everyone else's bits. */
const OTHERS = 0o007;

/** What of a node's access closing it to visitors changes. A store answers a node without a list with null. */
type Reach = { mode: Mode; acl?: readonly ModeACL[] | null };

/**
 * The access of a comment no visitor reads (`isKeptComment`), or of what is below it, made with `own`: no
 * share link's entry, and what everyone else had given to the group `users`.
 */
export const keptAccess = ({ mode, acl }: Reach): { mode: Mode; acl: ModeACL[] } => {
  const had = mode & OTHERS;
  const kept = withoutLinks(acl ?? []);
  return { mode: mode & ~OTHERS, acl: had ? mergeAcl([...kept, { gid: USERS_GID, mode: had }]) : kept };
};

/** What `keptAccess` changes of `own`; undefined when nothing. */
export const keptChange = (own: Reach): { mode?: Mode; acl?: ModeACL[] } | undefined => {
  const { mode, acl } = keptAccess(own);
  if (mode !== own.mode) return { mode, acl };
  return acl.length < (own.acl?.length ?? 0) ? { acl } : undefined;
};

/**
 * The access `own` of a comment on `on` as it was before `keptAccess`, for a change of access from above to
 * be made to: what the group `users` has in place of everyone else is everyone else's again. The entry
 * is the comment's own as well where `on` has one for the group itself.
 */
export const unkeptAccess = (own: Reach, on: Reach): { mode: Mode; acl: ModeACL[] } => {
  const isUsers = (entry: ModeACL) => entry.gid === USERS_GID;
  const acl = [...own.acl ?? []];
  const had = acl.filter(isUsers).reduce((mode, entry) => mode | entry.mode, 0) & OTHERS;
  return on.acl?.some(isUsers) ? { mode: own.mode | (had & on.mode), acl } : { mode: own.mode | had, acl: acl.filter((entry) => !isUsers(entry)) };
};
