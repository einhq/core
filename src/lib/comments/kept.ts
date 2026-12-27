/**
 * Which comments a share link does not open: those on a node that keeps what is said of it from
 * visitors (`VISITOR_ATTRS_ATTR`), a document. They are the household's words as its note is. The
 * comments on any other node, an album or a photo, are shown to whoever has its link.
 */

import { isLinkUid, VISITOR_ATTRS_ATTR } from '../access/constants.ts';
import type { ModeACL } from '../mode/mod.ts';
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
 * Whether no share link opens `child`, in `parent`: the comments folder of a file that keeps what is
 * said of it, or a comment in the comments folder of a folder that does, which has the folder's list of
 * attributes itself. Such a folder is not kept, as one of that name may hold documents.
 */
export const isKeptComment = (parent: { name: string; type: string; attrs?: object }, child: Commentish & { name: string }): boolean =>
  keepsWords(parent) &&
  (parent.type === NODE_TYPE_FILE ? child.name === COMMENTS_DIR && child.type === NODE_TYPE_DIRECTORY : parent.name === COMMENTS_DIR && isComment(child));

/** `acl` without the share links' entries. */
export const withoutLinks = (acl: readonly ModeACL[]): ModeACL[] => acl.filter((entry) => !isLinkUid(entry.uid));
