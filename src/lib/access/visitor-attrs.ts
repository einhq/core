/**
 * What of a node's attributes someone who has not signed in reads.
 *
 * A share link opens a node, and what the household says of it is in the node's attributes: a note,
 * tags, what other nodes it names. A node that lists the attributes a visitor reads
 * (`VISITOR_ATTRS_ATTR`) keeps the others from every visitor, however they came to read it: the VFS
 * leaves them out of each node it answers with (`shownTo`), and answers no question about them.
 */

import type { Ownership } from '../mode/mod.ts';
import { GUEST_UID, isLinkUid, VISITOR_ATTRS_ATTR } from './constants.ts';
import type { Access } from './types.ts';
import { isVisitor, verifyAccess } from './verify-access.ts';

/** The attributes that say what a file's bytes are, where they lie and when they were taken: whoever reads the bytes is served by them, and a shared album is laid out by them. */
const CONTENT_ATTRS: ReadonlySet<string> = new Set([
  'name',
  'mimetype',
  'size',
  'sha256',
  'writtenAt',
  'lostAt',
  'immutable',
  'frozen',
  'sourceId',
  'shown',
  'takenAt',
  'takenAtUtc',
  'takenAtManual',
  'width',
  'height',
  'duration',
]);

type Shown = { props: Ownership; attrs: Record<string, unknown> };

/** Whether `access` reads things as an account too: a link that shows things as one (`share-link create --as`). */
export const readsAsAccount = (access: Access): boolean => access.uid !== GUEST_UID && !isLinkUid(access.uid);

/** What the account a link shows things as reads by itself, without what the link opens. */
export const withoutLinkGrant = (access: Access): Access => {
  if (!access.link) return access;
  const { uid: _, ...link } = access.link;
  return { ...access, link };
};

/** Whether `node` keeps attributes from `access`: a visitor, not one that reads the node as an account. */
export const withholdsAttrs = (access: Access, node: Shown): boolean => {
  if (!isVisitor(access)) return false;
  const listed = node.attrs[VISITOR_ATTRS_ATTR];
  if (listed === undefined || listed === null) return false;
  return !(readsAsAccount(access) && verifyAccess(withoutLinkGrant(access), node.props, 'r'));
};

/** `node` as `access` reads it: without the attributes it keeps from it, the list of those it shows among them. */
export const shownTo = <N extends Shown>(access: Access, node: N): N => {
  if (!withholdsAttrs(access, node)) return node;
  const listed: unknown = node.attrs[VISITOR_ATTRS_ATTR];
  const shown = new Set<unknown>(Array.isArray(listed) ? listed : []);
  const attrs = Object.fromEntries(Object.entries(node.attrs).filter(([name]) => name !== VISITOR_ATTRS_ATTR && (CONTENT_ATTRS.has(name) || shown.has(name))));
  return { ...node, attrs };
};

/** Whether a question by these attributes could tell `access` of one a node keeps from it. */
export const asksWithheld = (access: Access, names: string[]): boolean => isVisitor(access) && names.some((name) => !CONTENT_ATTRS.has(name));
