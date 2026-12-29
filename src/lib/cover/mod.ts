/**
 * A node's cover: its `coverPhoto` child (`COVER_LINK_NAME`, `@ein/paths`), a softlink to a picture
 * or the picture itself.
 *
 * Albums, people, locations and devices all carry one.
 */

import { resolve } from '@std/path';
import type { Access } from '../access/types.ts';
import type { NodeChild, NodeId, NodePath } from '../../vfs/node.ts';
import type { ModuleVFS } from '../../vfs/node-vfs.ts';
import { COVER_LINK_NAME } from '../paths.ts';
import { matchLinkAccess } from '../access/hidden-links.ts';

export { COVER_LINK_NAME };

export type SetCoverOptions = {
  /**
   * Who owns the link. Default: the caller. Only an administrator may name another user. Whoever
   * may write the node may replace its cover, whoever owns the link.
   */
  uid?: number;
  gid?: number;
  /** Attrs on the link itself — a sweep marks a cover it picked (`autoCover`), so it may pick again. */
  attrs?: Record<string, unknown>;
};

/** Point a node's cover at `target`, replacing any cover it had. */
export const setCover = async (vfs: ModuleVFS, access: Access, ownerPath: string, target: string, opts: SetCoverOptions = {}): Promise<void> => {
  const linkPath = `${ownerPath}/${COVER_LINK_NAME}`;
  if (await vfs.exists(access, linkPath, { follow: false })) {
    await vfs.unlink(access, linkPath, ownerPath, { follow: false });
  }
  await vfs.create(access, 'softlink', ownerPath, COVER_LINK_NAME, {
    props: { uid: opts.uid ?? access.uid, gid: opts.gid ?? access.gid, mode: 0o777, softlink: target },
    ...(opts.attrs ? { attrs: opts.attrs } : {}),
  });
  // A cover chosen among hidden nodes is listed only to whoever may read it.
  await matchLinkAccess(vfs, [resolve(ownerPath, target)]);
};

/** A node a cover is looked for on; `children` when the caller has them, as from a listing with `childLinks`. */
export type CoverOwner = { path: NodePath; id: NodeId; children?: readonly NodeChild[] };

/**
 * Where each owner's cover picture is, by the owner's path, for a listing to answer with: one read
 * of the owners' children, for those without theirs, and one of the covers among them. An owner is
 * absent when it has no cover, or one the caller may not read. Whether what a cover links to is
 * still there is not looked at.
 */
export const coverPaths = async (vfs: ModuleVFS, access: Access, owners: readonly CoverOwner[]): Promise<Map<NodePath, NodePath>> => {
  const unlisted = owners.flatMap((owner) => owner.children ? [] : [owner.id]);
  const listed = unlisted.length > 0 ? await vfs.getChildLinksByIds(access, unlisted) : undefined;
  const links = owners.flatMap((owner) => {
    const link = (owner.children ?? listed?.get(owner.id))?.find((child) => child.name === COVER_LINK_NAME);
    return link ? [{ owner: owner.path, id: link.id }] : [];
  });
  if (links.length === 0) return new Map();

  const covers = await vfs.getNodesByIds(access, links.map((link) => link.id));
  return new Map(links.flatMap(({ owner, id }) => {
    const cover = covers.get(id);
    if (!cover) return [];
    return [[owner, cover.props.softlink ? resolve(owner, cover.props.softlink) : `${owner}/${COVER_LINK_NAME}`]];
  }));
};
