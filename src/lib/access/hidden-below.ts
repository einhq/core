/**
 * The hidden mark (`MODE_HIDDEN`) on what lies in a hidden folder (EIN-2191). What is made in a
 * hidden folder or moved into it takes the folder's mark, whoever owns it, so that it is found as
 * hidden and stays hidden wherever it is moved. `markBelow` is for what a move brought along, and for
 * what lies there without it.
 */

import { dirname, join } from '@std/path';
import type { NodeVFS } from '../../vfs/node-vfs.ts';
import type { Node, NodeId, NodePath } from '../../vfs/node.ts';
import { NODE_TYPE_FILE } from '../../vfs/types/file.ts';
import { MODE_HIDDEN } from '../mode/constants.ts';
import { isHiddenMode } from '../mode/level.ts';
import { ADMIN_ACCESS } from './constants.ts';
import type { Access } from './types.ts';
import { withoutHidden } from '../auth/hidden.ts';

/** Folders listed at once. */
const LIST_BATCH = 500;

type MarkBelowOptions = {
  /** Whose write it is; it is made with the administrator's rights. */
  writer?: Access;
  /** Only find them. */
  dryRun?: boolean;
  signal?: AbortSignal;
};

type MarkedBelow = {
  /** What was marked, or with `dryRun` would be, parents before what is in them. */
  marked: { path: NodePath; node: Node }[];
  /** What could not be listed or marked, and why. */
  failed: { path: NodePath; error: unknown }[];
};

/**
 * Mark what lies below the hidden nodes at `roots` without the mark. Left as they are: a softlink,
 * which has the access its target calls for (`matchLinkAccess`), what another store has mounted there,
 * what a hard link elsewhere keeps in sight, what someone else keeps under a file (a comment), which the
 * file's owner could not show again, and what is below each of these; and what is below a node
 * that has the mark, which is a root of its own.
 */
export const markBelow = async (vfs: NodeVFS, roots: NodePath[], opts: MarkBelowOptions = {}): Promise<MarkedBelow> => {
  const { signal } = opts;
  const writer: Access = { ...opts.writer ?? ADMIN_ACCESS, admin: true, seesHidden: true };
  const result: MarkedBelow = { marked: [], failed: [] };
  const mounted = new Set(vfs.mounts(ADMIN_ACCESS).map((mount) => mount.point.absPath));
  const seen = new Set<NodeId>();

  /** Whether `path` lies under a file that `node`'s owner does not own. */
  const isAnothersUnderFile = async (path: NodePath, node: Node): Promise<boolean> => {
    for (let at = dirname(path); at !== '/'; at = dirname(at)) {
      const above = await vfs.get(ADMIN_ACCESS, at);
      if (above.type === NODE_TYPE_FILE) return above.props.uid !== node.props.uid;
    }
    return false;
  };

  let level = roots;
  while (level.length > 0 && !signal?.aborted) {
    const next: NodePath[] = [];
    for (let start = 0; start < level.length && !signal?.aborted; start += LIST_BATCH) {
      const dirs = level.slice(start, start + LIST_BATCH);
      const unmarked: { path: NodePath; node: Node; childCount: number }[] = [];
      for (const [i, listing] of (await vfs.childrenMany(ADMIN_ACCESS, dirs, { all: true })).entries()) {
        if (listing.status === 'rejected') {
          result.failed.push({ path: dirs[i], error: listing.reason });
          continue;
        }
        for (const { name, node, childCount } of listing.value) {
          const path = join(dirs[i], name);
          if (isHiddenMode(node.props.mode) || node.props.softlink || mounted.has(path) || seen.has(node.id)) continue;
          seen.add(node.id);
          unmarked.push({ path, node, childCount });
        }
      }

      // Read without hidden things, a node here is found only by a name outside.
      const inSight = await vfs.getNodesByIds(withoutHidden(ADMIN_ACCESS), unmarked.map(({ node }) => node.id));
      const due: typeof unmarked = [];
      for (const entry of unmarked) {
        if (!inSight.has(entry.node.id) && !await isAnothersUnderFile(entry.path, entry.node)) due.push(entry);
      }
      const settled = opts.dryRun
        ? undefined
        : await vfs.updateEach(writer, due.map(({ path, node }) => ({ ref: path, props: { mode: node.props.mode | MODE_HIDDEN } })), { signal });
      for (const [i, { path, node, childCount }] of due.entries()) {
        const outcome = settled?.[i];
        if (outcome?.status === 'rejected') {
          if (!signal?.aborted) result.failed.push({ path, error: outcome.reason });
          continue;
        }
        result.marked.push({ path, node });
        if (childCount > 0) next.push(path);
      }
    }
    level = next;
  }
  return result;
};
