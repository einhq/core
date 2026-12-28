/**
 * The list of the attributes a visitor reads (`VISITOR_ATTRS_ATTR`) on what lies in a folder that has
 * one. What is made in such a folder or moved into it takes the folder's. `keepBelow` is for what a
 * moved folder brought along, and for what lies there without it.
 */

import { join } from '@std/path';
import { NodeNotFoundError } from '../../vfs/errors.ts';
import type { NodeVFS } from '../../vfs/node-vfs.ts';
import type { Node, NodeId, NodePath } from '../../vfs/node.ts';
import { NODE_TYPE_DIRECTORY } from '../../vfs/types/directory.ts';
import { NODE_TYPE_FILE } from '../../vfs/types/file.ts';
import { keepsWords } from '../comments/kept.ts';
import { ADMIN_ACCESS, VISITOR_ATTRS_ATTR } from './constants.ts';
import type { Access } from './types.ts';

/** Folders listed at once. */
const LIST_BATCH = 100;

/** Nodes read at once. */
const READ_BATCH = 50;

/** A folder that has the list, and the list. */
type ListedFolder = { path: NodePath; list: unknown };

type KeepBelowOptions = {
  /** Whose write it is; it is made with the administrator's rights. */
  writer?: Access;
  /** Only find them. */
  dryRun?: boolean;
  signal?: AbortSignal;
  /** How many names each node has, where `vfs` itself asks, which reads them at once; each node is read for it otherwise. */
  countNames?: (ids: NodeId[]) => Promise<Map<NodeId, number>>;
  /** The folders looked in already, which are passed over; those looked in now are added. */
  seen?: Set<NodePath>;
};

type KeptBelow = {
  /** What was given the list, or with `dryRun` would be, folders before what is in them. */
  kept: { path: NodePath; node: Node }[];
  /** What could not be listed or written, and why; not what was removed meanwhile. */
  failed: { path: NodePath; error: unknown }[];
};

/**
 * Give the files and folders below `roots` that have no list of their own the one of the folder they
 * lie in. Left as they are: a softlink, what has another hard link, which may be shown elsewhere, what
 * another store has mounted there, what is neither a file nor a folder, an album say, which takes no list when it is
 * made there either, and what is below each of these or below a file. A folder is
 * given it before it is listed, so what is made in it meanwhile has it too.
 */
export const keepBelow = async (vfs: NodeVFS, roots: ListedFolder[], opts: KeepBelowOptions = {}): Promise<KeptBelow> => {
  const { signal, seen = new Set<NodePath>() } = opts;
  const writer: Access = { ...opts.writer ?? ADMIN_ACCESS, admin: true, seesHidden: true };
  const result: KeptBelow = { kept: [], failed: [] };
  const fail = (path: NodePath, error: unknown) => {
    if (!(error instanceof NodeNotFoundError)) result.failed.push({ path, error });
  };
  const mounted = new Set(vfs.mounts(ADMIN_ACCESS).map((mount) => mount.point.absPath));

  const due = [...roots];
  while (due.length > 0 && !signal?.aborted) {
    const folders = due.splice(-LIST_BATCH).filter(({ path }) => !seen.has(path));
    for (const { path } of folders) seen.add(path);

    const found: { path: NodePath; node: Node; list: unknown }[] = [];
    for (const [i, listing] of (await vfs.childrenMany(ADMIN_ACCESS, folders.map(({ path }) => path), { all: true })).entries()) {
      if (listing.status === 'rejected') {
        fail(folders[i].path, listing.reason);
        continue;
      }
      for (const { name, node } of listing.value) {
        const path = join(folders[i].path, name);
        const isFolder = node.type === NODE_TYPE_DIRECTORY;
        if ((!isFolder && node.type !== NODE_TYPE_FILE) || node.props.softlink || mounted.has(path)) continue;
        if (isFolder || !keepsWords(node)) found.push({ path, node, list: folders[i].list });
      }
    }

    // A listing carries no link count.
    const single: typeof found = [];
    if (opts.countNames && found.length > 0) {
      const names = await opts.countNames(found.map(({ node }) => node.id));
      single.push(...found.filter(({ node }) => (names.get(node.id) ?? 1) <= 1));
    }
    for (let start = 0; !opts.countNames && start < found.length && !signal?.aborted; start += READ_BATCH) {
      const some = found.slice(start, start + READ_BATCH);
      const read = await Promise.allSettled(some.map(({ path }) => vfs.get(ADMIN_ACCESS, path, { follow: false })));
      for (const [i, outcome] of read.entries()) {
        if (outcome.status === 'rejected') fail(some[i].path, outcome.reason);
        else if (outcome.value.props.count <= 1) single.push({ ...some[i], node: outcome.value });
      }
    }
    for (const { path, node } of single) {
      if (keepsWords(node)) due.push({ path, list: node.attrs[VISITOR_ATTRS_ATTR] });
    }

    const unlisted = single.filter(({ node }) => !keepsWords(node));
    const settled = opts.dryRun
      ? undefined
      : await vfs.updateEach(writer, unlisted.map(({ path, list }) => ({ ref: path, attrs: { [VISITOR_ATTRS_ATTR]: list } })), { signal });
    for (const [i, { path, node, list }] of unlisted.entries()) {
      const outcome = settled?.[i];
      if (outcome?.status === 'rejected') {
        if (!signal?.aborted) fail(path, outcome.reason);
        continue;
      }
      result.kept.push({ path, node });
      if (node.type === NODE_TYPE_DIRECTORY) due.push({ path, list });
    }
  }
  return result;
};
