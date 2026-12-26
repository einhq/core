/**
 * The names of the entities in a root — the people in `/archive/people` — kept in memory per VFS,
 * for a completion that asks at every keystroke of roots holding tens of thousands.
 *
 * A root is listed once, reading only the attrs a name comes from, and then follows the VFS's
 * events: an entity created, changed, moved or removed changes its own entry. After `REFRESH_MS`
 * the root is listed again behind the answer, which covers a write the VFS never announced; nobody
 * waits for that. Callers asking at once share one listing, and a failed one is not kept.
 *
 * What is kept is every entity's, read with administrative access: a caller shows a reader only
 * those whose `ownership` lets them read it, in a root they may list.
 */

import { ADMIN_ACCESS } from './access/constants.ts';
import { nodeOwnership } from './access/verify-access.ts';
import type { NodeOwnership } from './api/mod.ts';
import type { Node, NodeType } from '../vfs/node.ts';
import type { ModuleVFS } from '../vfs/node-vfs.ts';
import type { NodeEvent } from '../vfs/types.ts';

/** How old a listing may be before it is read again. */
const REFRESH_MS = 10 * 60_000;

/** What separates the words of a name, and of a query. */
export const WORD_BREAK = /[\s\-_]+/;

/** A name in lower case, and its words. */
export type SearchedName = { value: string; words: string[] };

/** One entity: what it is called, what it is stored as, who may read and change it, and the names it is found by. */
type EntityName = { name: string; childName: string; ownership: NodeOwnership; searched: SearchedName[] };

/** The attrs an entity's name comes from. */
const NAME_ATTRS = ['name', 'title', 'label'];

/** Entities by their name in the root. */
type Names = Map<string, EntityName>;

type Kept = {
  names?: Names;
  /** When `names` was listed. */
  at: number;
  /** The listing under way, and the events since it began, which it may have missed. */
  reading?: Promise<Names>;
  missed: NodeEvent[];
  watching: Promise<void>;
};

const kept = new WeakMap<ModuleVFS, Map<string, Kept>>();

const entityName = (childName: string, node: Node): EntityName => {
  const attrs = node.attrs as { name?: string; title?: string; label?: string };
  const name = attrs.name?.trim() || attrs.title?.trim() || attrs.label?.trim() || childName;
  const searched = [...new Set([name, childName])].map((each) => each.toLowerCase()).map((value) => ({ value, words: value.split(WORD_BREAK) }));
  return { name, childName, ownership: nodeOwnership(node), searched };
};

/** The name `path` has right under `root`, or undefined when it is elsewhere. */
const childOf = (root: string, path: string | undefined): string | undefined => {
  if (!path?.startsWith(`${root}/`)) return undefined;
  const name = path.slice(root.length + 1);
  return name && !name.includes('/') ? name : undefined;
};

const apply = (names: Names, root: string, event: NodeEvent): void => {
  const from = event.type === 'moved' ? childOf(root, event.fromPath) : undefined;
  if (from !== undefined) names.delete(from);
  const name = childOf(root, event.path);
  if (name === undefined) return;
  if (event.type === 'deleted') names.delete(name);
  else names.set(name, entityName(name, event.node));
};

const list = (vfs: ModuleVFS, type: NodeType, root: string, entry: Kept): Promise<Names> => {
  entry.missed = [];
  const reading = vfs.children(ADMIN_ACCESS, root, { types: [type], attrs: NAME_ATTRS }).then((children) => {
    const names: Names = new Map(children.map((child) => [child.name, entityName(child.name, child.node)]));
    for (const event of entry.missed) apply(names, root, event);
    entry.names = names;
    entry.at = Date.now();
    return names;
  }).finally(() => {
    entry.reading = undefined;
    entry.missed = [];
  });
  entry.reading = reading;
  return reading;
};

/** The entities of `type` right under `root`; none when this instance has no such root. */
export const entityNames = async (vfs: ModuleVFS, type: NodeType, root: string): Promise<Iterable<EntityName>> => {
  let roots = kept.get(vfs);
  if (!roots) kept.set(vfs, roots = new Map());
  const key = `${type}\n${root}`;
  let entry = roots.get(key);
  if (!entry) {
    const fresh: Kept = { at: 0, missed: [], watching: Promise.resolve() };
    if (vfs.subscribe) {
      fresh.watching = vfs.subscribe(() => ADMIN_ACCESS, (event) => {
        if (fresh.reading) fresh.missed.push(event);
        if (fresh.names) apply(fresh.names, root, event);
      }, { nodeTypes: [type], eventTypes: ['created', 'updated', 'moved', 'deleted'] }).then(() => {});
    }
    roots.set(key, entry = fresh);
  }
  await entry.watching;

  // A VFS that announces nothing is listed at each call.
  if (entry.names && vfs.subscribe) {
    if (Date.now() - entry.at > REFRESH_MS && !entry.reading) list(vfs, type, root, entry).catch(() => {});
    return entry.names.values();
  }
  return (await (entry.reading ?? list(vfs, type, root, entry)).catch((): Names => new Map())).values();
};
