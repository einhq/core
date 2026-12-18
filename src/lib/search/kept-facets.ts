/**
 * Store-counted `search --facets` answers, kept per VFS and reader until a change could move them.
 *
 * Counting the whole archive's timeline is one pass over every dated original, a second or more on
 * a busy store, and the Media page's time rail waits for it. What it counts changes far less often
 * than it is asked: a picture added, removed, re-dated or relabelled. So an answer is kept, shared
 * by every caller asking the same question as the same reader, and dropped only when the VFS
 * announces a change that can alter it (`moves`); the processing that keeps writing other attrs of
 * the same files leaves it be.
 *
 * A write the VFS never announces is seen after `KEEP_MS`: an answer older than that is still given
 * and counted again behind it, so the next caller has the new one.
 */

import { ADMIN_ACCESS } from '../access/constants.ts';
import { GROUPS_PATH } from '../paths.ts';
import { matchesCondition } from '../../vfs/query-eval.ts';
import type { AttrCondition } from '../../vfs/query.ts';
import type { Node, NodeType } from '../../vfs/node.ts';
import type { ModuleVFS } from '../../vfs/node-vfs.ts';
import type { NodeEvent } from '../../vfs/types.ts';
import type { UserId } from '../mode/mod.ts';
import type { Kind } from './filters.ts';
import { MEDIA_KIND_PREFIX, TAKEN_AT } from './filters.ts';

/** How long an answer is given without being counted again when no change was announced. */
const KEEP_MS = 5 * 60_000;
/** At most this many answers are kept; the oldest goes first. */
const KEEP_MAX = 64;

/** What a kept answer counted: the store query `--facets` restated (see `FacetAggregate` in mod.ts). */
export type KeptFacetsSpec = {
  types?: NodeType[];
  birthUid?: UserId;
  within?: string;
  notWithin?: string[];
  where: AttrCondition[];
  kinds?: Kind[];
};

type Entry<T> = { spec: KeptFacetsSpec; at: number; answer: Promise<T>; refreshing?: boolean };

type Kept = { watched: Promise<boolean>; entries: Map<string, Entry<unknown>> };

const keptPerVfs = new WeakMap<ModuleVFS, Kept>();

/**
 * Whether `node` is one the query counts, judged on the node alone.
 *
 * `within` and `notWithin` are left out: a node linked into several places is announced under one
 * path, so judging by it could miss a change to a node counted under another. Saying yes too often
 * only counts again.
 */
const counted = (spec: KeptFacetsSpec, node: Node | undefined): boolean => {
  if (!node) return false;
  if (spec.types && !spec.types.includes(node.type)) return false;
  if (spec.birthUid !== undefined && node.props.birthtime?.uid !== spec.birthUid) return false;
  if (!spec.where.every((condition) => matchesCondition(node.attrs, condition))) return false;
  if (spec.kinds) {
    const mimetype = node.attrs.mimetype;
    if (typeof mimetype !== 'string' || !spec.kinds.some((kind) => mimetype.startsWith(MEDIA_KIND_PREFIX[kind]))) return false;
  }
  return true;
};

/** What a counted node adds to the answer: its type, mimetype, capture day and labels. */
const contribution = (node: Node): string => {
  const takenAt = node.attrs[TAKEN_AT as string];
  return JSON.stringify([node.type, node.attrs.mimetype ?? null, typeof takenAt === 'string' ? takenAt.slice(0, 10) : null, node.attrs.labels ?? null]);
};

const ownership = (node: Node | undefined): string => node ? JSON.stringify([node.props.mode, node.props.uid, node.props.gid, node.props.acl ?? null]) : '';

/**
 * Whether `event` can change what a query of `spec` counts.
 *
 * - who belongs to which group, or who may read a node: whom each answer counts for changes;
 * - a node that is not a file moved or removed: whatever is under it went with it;
 * - a node that is counted, or was, added, removed, moved, or changed in what it adds.
 */
export const moves = (spec: KeptFacetsSpec, event: NodeEvent): boolean => {
  if (event.path === GROUPS_PATH || event.path.startsWith(`${GROUPS_PATH}/`)) return true;
  if (event.type === 'updated' && ownership(event.previousNode) !== ownership(event.node)) return true;
  if ((event.type === 'moved' || event.type === 'deleted') && event.node.type !== 'file') return true;

  if (event.type !== 'updated') return counted(spec, event.node);
  const before = event.previousNode;
  const wasCounted = before === undefined || counted(spec, before);
  const isCounted = counted(spec, event.node);
  if (wasCounted !== isCounted) return true;
  return isCounted && (before === undefined || contribution(before) !== contribution(event.node));
};

/** The answers kept for `vfs`; whether it announces its changes, without which nothing is kept past one ask. */
const keptFor = async (vfs: ModuleVFS): Promise<{ entries: Map<string, Entry<unknown>>; watched: boolean }> => {
  let kept = keptPerVfs.get(vfs);
  if (!kept) {
    const entries = new Map<string, Entry<unknown>>();
    const watched = vfs.subscribe
      ? vfs.subscribe(() => ADMIN_ACCESS, (event) => {
        for (const [key, entry] of entries) if (moves(entry.spec, event)) entries.delete(key);
      }, { eventTypes: ['created', 'updated', 'moved', 'deleted'] }).then(() => true)
      : Promise.resolve(false);
    keptPerVfs.set(vfs, kept = { watched, entries });
  }
  return { entries: kept.entries, watched: await kept.watched };
};

/**
 * `count()`, the facets `spec` asks as `reader` asks them, kept as the file's comment says. Callers
 * asking the same while it is counted share the one count. A failed count is not kept.
 */
export const keptFacets = async <T>(vfs: ModuleVFS, reader: string, spec: KeptFacetsSpec, count: () => Promise<T>): Promise<T> => {
  const { entries, watched } = await keptFor(vfs);
  if (!watched) return await count();

  const key = `${reader}\n${JSON.stringify(spec)}`;
  const start = (): Entry<T> => {
    const entry: Entry<T> = { spec, at: Date.now(), answer: count() };
    entry.answer.catch(() => {
      if (entries.get(key) === entry) entries.delete(key);
    });
    entries.delete(key);
    entries.set(key, entry as Entry<unknown>);
    while (entries.size > KEEP_MAX) entries.delete(entries.keys().next().value!);
    return entry;
  };

  const kept = entries.get(key) as Entry<T> | undefined;
  if (!kept) return await start().answer;

  if (Date.now() - kept.at > KEEP_MS && !kept.refreshing) {
    // Given as it is, and counted again behind it: the fresh count replaces it once it is in, so a
    // change dropped while it was counted is not overwritten by an answer from before the change.
    kept.refreshing = true;
    const fresh: Promise<T> = count();
    fresh.then((answer) => {
      if (entries.get(key) === kept) Object.assign(kept, { at: Date.now(), answer: Promise.resolve(answer), refreshing: false });
    }, () => {
      kept.refreshing = false;
    });
  }
  return await kept.answer;
};
