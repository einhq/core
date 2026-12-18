/**
 * Softlinks to private media (EIN-2075).
 *
 * A softlink is made at `0777`, anyone's to list, and it names its target: a tag's, an album
 * member's or a cover's link to private media (`isPrivateMediaMode`), or to something inside a
 * private album, would tell whoever lists its folder what is there. So such a link takes the access
 * of the private node its target lies in — its group, mode and access list — and is listed, counted
 * and followed by exactly whoever may read that node. Once nothing on the way is private, the link
 * is anyone's again, in its folder's group.
 *
 * The links are found and changed as the administrator: they are anyone's, and whoever changed the
 * media's access may be someone who cannot list the folders they sit in.
 */

import { dirname, join } from '@std/path';
import { createLogger } from '../../managers/logger/mod.ts';
import type { ModuleVFS } from '../../vfs/node-vfs.ts';
import type { LinkEntry } from '../../vfs/query.ts';
import type { Node, NodePath } from '../../vfs/node.ts';
import type { NodeChange } from '../../vfs/types.ts';
import { isPrivateMediaMode } from '../mode/level.ts';
import type { ModeACL } from '../mode/types.ts';
import { ADMIN_ACCESS } from './constants.ts';

const logger = createLogger('private-links');

/** A link's mode when nothing it leads through is private. */
const LINK_MODE = 0o777;

/** Links matched in one go at most: every link into a private album, say. */
const LINK_LIMIT = 100_000;

/** Paths read at once while finding what a link's target lies in. */
const READ_CONCURRENCY = 16;

/** `/a/b/c` → `/a`, `/a/b`, `/a/b/c`. */
const pathsDown = (path: NodePath): NodePath[] => {
  const steps: NodePath[] = [];
  let at = '/';
  for (const part of path.split('/').filter(Boolean)) steps.push(at = join(at, part));
  return steps;
};

const sameAcl = (a: readonly ModeACL[], b: readonly ModeACL[]): boolean =>
  a.length === b.length && a.every((entry, i) => entry.mode === b[i].mode && entry.uid === b[i].uid && entry.gid === b[i].gid);

/**
 * Give the softlinks pointing at or under `paths` the access their targets call for: the group,
 * mode and access list of the first private node on the way to the target, or, once there is none,
 * anyone's again. What a change of the access of `paths` calls for, and a link just made to one of
 * them. Returns how many links were changed.
 */
export const matchLinkAccess = async (vfs: ModuleVFS, paths: NodePath[]): Promise<number> => {
  if (paths.length === 0) return 0;
  // A link under two folders is found at each path it has; it is changed once.
  const found = new Map<string, LinkEntry>();
  for (const link of await vfs.findLinksUnder(ADMIN_ACCESS, paths, LINK_LIMIT)) if (!found.has(link.id)) found.set(link.id, link);
  const links = [...found.values()];
  if (links.length === 0) return 0;

  // Each path on the way read once for every link sharing it.
  const nodes = new Map<NodePath, Promise<Node | undefined>>();
  const nodeAt = (path: NodePath) => {
    let node = nodes.get(path);
    if (!node) nodes.set(path, node = vfs.get(ADMIN_ACCESS, path).catch(() => undefined));
    return node;
  };
  const privateOn = async (target: NodePath): Promise<Node | undefined> => {
    for (const path of pathsDown(target)) {
      const node = await nodeAt(path);
      if (!node) return undefined;
      if (isPrivateMediaMode(node.props.mode)) return node;
    }
    return undefined;
  };

  const changeOf = async (link: LinkEntry): Promise<NodeChange | undefined> => {
    const props = link.node.props;
    const holder = await privateOn(link.target);
    if (holder) {
      const acl = holder.props.acl ?? [];
      if (props.gid === holder.props.gid && props.mode === holder.props.mode && sameAcl(props.acl ?? [], acl)) return undefined;
      return { ref: link.absPath, readlink: true, props: { gid: holder.props.gid, mode: holder.props.mode, acl } };
    }
    // Hidden before, as a link to private media is: anyone's again, in its folder's group as a new
    // node is, so the private group is not named on it.
    if (!isPrivateMediaMode(props.mode)) return undefined;
    const folder = await nodeAt(dirname(link.absPath));
    return { ref: link.absPath, readlink: true, props: { ...(folder ? { gid: folder.props.gid } : {}), mode: LINK_MODE, acl: [] } };
  };

  const changes: NodeChange[] = [];
  for (let offset = 0; offset < links.length; offset += READ_CONCURRENCY) {
    const batch = await Promise.all(links.slice(offset, offset + READ_CONCURRENCY).map(changeOf));
    for (const change of batch) if (change) changes.push(change);
  }
  if (changes.length === 0) return 0;

  const settled = await vfs.updateEach(ADMIN_ACCESS, changes);
  let changed = 0;
  settled.forEach((outcome, i) => {
    if (outcome.status === 'fulfilled') changed++;
    else logger.warn('a link to private media was not given its access', { path: changes[i].ref, error: outcome.reason });
  });
  return changed;
};
