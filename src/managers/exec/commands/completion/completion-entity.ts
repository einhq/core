/**
 * completion-entity — name completion over the things media hangs off.
 *
 * What backs the `@`-mention popup in the search box. It answers the one
 * question a completion asks — "which people, locations, albums or devices are
 * called something like this?" — and deliberately answers *only* that. The kinds
 * are core's and the installed modules' node types that have a root.
 *
 * `search` is the wrong tool for a keystroke: it fans out to every provider,
 * each in its own subshell, and several embed the query with a model. A
 * completion needs names, not semantics, so this is one command, no subshells,
 * no embeddings, over the names each kind's root holds, kept in memory
 * (`entityNames`).
 */

import { parseArgs } from '../../../../lib/args/mod.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';
import { completions } from '../../../../lib/contributions/registry.ts';
import type { NodeType } from '../../../../vfs/mod.ts';
import { listingAccess, verifyAccess } from '../../../../lib/access/verify-access.ts';
import { entityNames, type SearchedName, WORD_BREAK } from '../../../../lib/entity-names.ts';
import type { EntityCompleteHit, EntityCompleteResult } from '../../../../lib/api/mod.ts';

/**
 * The kinds an `@` can resolve to, and where each lives: the node types that have a `root`,
 * core's (`CORE_NODE_TYPES`) and the installed modules' (`mod.json` `nodeTypes`), read at each call so a module set up later is completable at once.
 */
type EntityKind = string;
const entities = (): Record<EntityKind, { type: NodeType; root: string }> => completions();
const isKind = (value: string): value is EntityKind => value in entities();

const DEFAULT_LIMIT = 8;

/** Whether the caller may list `root`, as listing it decides; a root this instance does not have is not listed. */
const mayList = async (cmd: Command, root: string): Promise<boolean> => {
  const access = listingAccess(cmd.access);
  const node = await cmd.sys.vfs.get(access, root).catch(() => undefined);
  return node !== undefined && verifyAccess(access, node.props, 'r') && verifyAccess(access, node.props, 'x');
};

/**
 * Where an in-order match of every query word as the start of a name word begins, words of the
 * name skipped between them: the index of the name word the first query word starts, or -1 when
 * the words do not all match. Taking each query word's earliest match is enough: a later one
 * leaves fewer name words for the rest.
 */
const wordsMatchAt = (queryWords: string[], words: string[]): number => {
  let first = -1;
  let at = 0;
  for (const queryWord of queryWords) {
    while (at < words.length && !words[at].startsWith(queryWord)) at++;
    if (at === words.length) return -1;
    if (first < 0) first = at;
    at++;
  }
  return first;
};

/**
 * Exact, then prefix, then word-prefix, then substring.
 *
 * A word prefix sits between the other two on purpose: typing `strand` should
 * offer "Anna Strand-Berg" ahead of someone whose name merely contains
 * the letters, because it is how people search for a surname.
 *
 * Several words count as one prefix when each starts a word of the name, in
 * order, words skipped between them: `anna strand` is a prefix of "Anna K
 * Strand-Berg", the way people write a name without its middle one, and
 * `k strand` a word prefix of it.
 *
 * The VFS child name and `attrs.name` (else `attrs.title`, which a recipe
 * keeps its title in, or `attrs.label`, a device's) are both searched. The latter is the label shown in the
 * UI, while the former remains a useful way to find an entity whose
 * human-friendly name was changed after it was created.
 */
const score = (query: string, queryWords: string[], { value, words }: SearchedName): number => {
  if (value === query) return 1;
  if (value.startsWith(query)) return 0.9;
  const matchAt = queryWords.length > 1 ? wordsMatchAt(queryWords, words) : -1;
  if (matchAt === 0) return 0.9;
  if (matchAt > 0 || words.some((word) => word.startsWith(query))) return 0.7;
  if (value.includes(query)) return 0.4;

  // A compact ordered-character match catches the small omissions people make
  // while typing without turning a one-letter query into every entity. It is a
  // fallback behind the explainable exact/prefix matches above.
  if (query.length < 2) return 0;
  let cursor = 0;
  let first = -1;
  for (const char of query) {
    const index = value.indexOf(char, cursor);
    if (index < 0) return 0;
    if (first < 0) first = index;
    cursor = index + 1;
  }
  const span = cursor - first;
  return 0.15 + 0.2 * (query.length / span);
};

const completeKind = async (cmd: Command, kind: EntityKind, query: string, limit: number): Promise<EntityCompleteHit[]> => {
  const { type, root } = entities()[kind];
  if (!await mayList(cmd, root)) return [];

  const queryWords = query.split(WORD_BREAK).filter(Boolean);
  const hits: EntityCompleteHit[] = [];
  for (const { name, childName, ownership, searched } of await entityNames(cmd.sys.vfs, type, root)) {
    let value = 0;
    for (const each of searched) value = Math.max(value, score(query, queryWords, each));
    if (value > 0 && verifyAccess(cmd.access, ownership, 'r')) hits.push({ kind, type, name, path: `${root}/${childName}`, score: value, ownership });
  }

  return hits.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)).slice(0, limit);
};

export const completeEntity = async (cmd: Command): CmdReturn => {
  const flags = parseArgs(cmd.args, { string: ['kind', 'limit'], alias: { l: 'limit' } });

  const query = flags._.join(' ').trim().toLowerCase();
  if (!query) {
    await cmd.writeJSON({ results: [] } satisfies EntityCompleteResult);
    return 0;
  }

  const limit = Math.max(parseInt(flags.limit ?? String(DEFAULT_LIMIT), 10) || DEFAULT_LIMIT, 1);

  const wanted: EntityKind[] = [];
  for (const raw of (flags.kind ?? '').split(',')) {
    const value = raw.trim();
    if (!value) continue;
    if (!isKind(value)) {
      await cmd.writeError(`completion-entity: unknown kind '${value}' (expected: ${Object.keys(entities()).join(', ')})\n`);
      return 1;
    }
    wanted.push(value);
  }
  if (wanted.length === 0) wanted.push(...Object.keys(entities()));

  // In parallel: a kind whose names are not in memory yet is a listing of its root, and a
  // completion waits on the slowest one rather than on their sum.
  const perKind = await Promise.all(wanted.map((kind) => completeKind(cmd, kind, query, limit)));

  // Round-robin across kinds, best of each first. A flat sort by score lets a
  // kind with thousands of entries fill every slot; taking one from each kind
  // per pass keeps every kind reachable while still leading with the best match.
  const queues = perKind.map((hits) => [...hits].sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)));
  const results: EntityCompleteHit[] = [];
  while (results.length < limit && queues.some((queue) => queue.length > 0)) {
    // Whichever kind's *next* hit is strongest goes next, so a weak match in one
    // kind never outranks a strong one in another.
    let best = -1;
    for (const [index, queue] of queues.entries()) {
      if (queue.length === 0) continue;
      if (best < 0 || queue[0].score > queues[best][0].score) best = index;
    }
    if (best < 0) break;
    results.push(queues[best].shift()!);
    // Move that kind to the back of the queue order so the next pass prefers the
    // others at equal score.
    queues.push(queues.splice(best, 1)[0]);
  }

  if (cmd.json) {
    await cmd.writeJSON({ results } satisfies EntityCompleteResult);
    return 0;
  }

  for (const hit of results) {
    await cmd.writeLn(`${(hit.score * 100).toFixed(0).padStart(3)}%  ${hit.kind.padEnd(7)}  ${hit.name}  (${hit.path})`);
  }
  return 0;
};

completeEntity.spec = {
  name: 'completion-entity',
  effect: 'read' as const,
  description: 'Complete a person, location, album or device by name',
  args: [
    { name: 'query', type: 'string' as const, description: 'the partial name typed so far' },
  ],
  flags: [
    {
      name: 'kind',
      type: 'string' as const,
      description: 'restrict to these kinds, comma-separated: device, and whichever the installed modules declare (person, location, album)',
    },
    { name: 'limit', type: 'string' as const, description: `maximum suggestions (default ${DEFAULT_LIMIT})` },
  ],
};
