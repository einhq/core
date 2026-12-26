/**
 * Candidate sources for `search`.
 *
 * Exactly one source *drives* a query — it produces candidates in pages — and
 * every other active filter degrades to a predicate applied to those
 * candidates. This is what lets any subset of filters work on its own: with no
 * text query the timeline drives, with no filters at all the timeline still
 * drives (ordered by takenAt).
 *
 * A source hands back whatever it has; deciding what survives is the caller's
 * job (see `mod.ts`), because only the caller knows which filters are already
 * satisfied by the driver itself.
 */

import type { Node, NodeId } from '../../vfs/node.ts';
import { compareText, NAME_LANGUAGES, type NameLanguage, type NodeQueryCursor, type NodeQueryOrder } from '../../vfs/query.ts';
import { readSettings } from '../config/read-settings.ts';
import type { Command } from '../../client/mod.ts';
import { basename } from '@std/path';
import { TEMP_PATH } from '../paths.ts';
import { shq } from '../shell-quote/mod.ts';
import type { AttrCondition } from '../../vfs/query.ts';
import type { NodeType } from '../../vfs/node.ts';
import type { UserId } from '../mode/mod.ts';
import { type Region, regionContains } from './geo.ts';
import type { SearchChannel, SearchRankChannel } from '../api/search.ts';
import { ADMIN_ACCESS } from '../access/constants.ts';
import type { ModuleVFS } from '../../vfs/node-vfs.ts';

export type Candidate = {
  path: string;
  /** The node type a text provider said it found, which nothing has checked. */
  type?: string;
  score: number;
  /** Populated when the source already had it; otherwise loaded on demand. */
  node?: Node;
  /**
   * Ordering projection when the source is ordered (timeline): the **instant**,
   * `takenAtUtc`, or the `name` under a name sort. Never the wall clock — ordering
   * photographs by what their local clocks said interleaves timezones wrongly.
   */
  sortValue?: string | null;
  /**
   * The **wall clock**, `takenAt`, which is what a caller displays and buckets by.
   *
   * Carried separately from `sortValue` because the two answer different questions and a
   * candidate can arrive with one and not the other: a provider hands back both, while a
   * container listing has to load the node for either.
   */
  takenAt?: string | null;
  /**
   * Where the container that produced this candidate links it, when membership
   * is a softlink rather than the file itself living there.
   *
   * The candidate's `path` is always the file — that is its identity, and what
   * every enrichment reads. This is the other half: the edge that makes it a
   * member, and the only thing a caller may remove to unfile it.
   */
  memberPath?: string;
  /** Total members when an album-local photo stack collapses onto this candidate. */
  stackCount?: number;
  /** Node id, needed to build a keyset cursor positioned at this candidate. */
  id?: string;
  /** Position within an offset-paged source, same purpose. */
  index?: number;
  /** Coordinates resolved while region-filtering, so enrichment need not redo it. */
  point?: { lat: number; lng: number };
  /**
   * Where inside the file the match is, in seconds.
   *
   * Only a transcript chunk knows this: it is one window of a recording, so a hit on it is a
   * hit on a *moment* rather than on the whole file. Carried so the caller can open the file
   * at the words that matched instead of at the beginning of an hour of them.
   */
  atSeconds?: number;
  /** A text hit's rank in each channel that found it; see `fuseChannels`. */
  channels?: Partial<Record<SearchRankChannel, number>>;
  /**
   * A `name` hit whose name also carries the one date the search asks for ("Autumn trip 2014" for
   * "autumn trip" in 2014): it is what the search names, so the date filter keeps it when it has no
   * date of its own.
   */
  namesDate?: boolean;
  /**
   * A provider that finds its kinds wherever they are named it (`unlisted` in its `--kinds`
   * answer), so it is kept though it lies in an unlisted tree.
   */
  anywhere?: boolean;
};

export interface CandidateSource {
  readonly name: string;
  /**
   * The whole ordered set, for the sources that have one.
   *
   * Present exactly when the source is materialized rather than cursored, which
   * is also exactly when a date can be seeked to by position — see `seek`.
   */
  readonly items?: readonly Candidate[];
  /** Reposition a materialized source at an absolute index. */
  seek?(index: number): void;
  /** Returns up to `n` further candidates, or an empty array when exhausted. */
  pull(n: number): Promise<Candidate[]>;
  /**
   * Resume token positioned immediately *after* the given candidate.
   *
   * Deliberately not "the position the source has read to": the refill loop
   * over-pulls on purpose, so the source is routinely ahead of what the caller
   * actually consumed. Anchoring the cursor to a consumed candidate is what
   * keeps paging from skipping the difference.
   */
  cursorAt(candidate: Candidate): string | undefined;
  /**
   * What the providers said on stderr while answering — a content match that
   * timed out, a name lookup that failed. Each of those degrades the answer
   * without failing it, and a caller that never sees the line takes a page of
   * filename matches for the search it asked for.
   */
  warnings?: readonly string[];
}

/** The instant a node is ordered by — the same attr the store indexes on. */
export const sortKeyOf = (node: Node): string | null => (typeof node.attrs.takenAtUtc === 'string' ? node.attrs.takenAtUtc : null);

/** The wall clock a node displays and buckets under. */
export const wallClockOf = (node: Node): string | null => (typeof node.attrs.takenAt === 'string' ? node.attrs.takenAt : null);

/**
 * The name a hit is shown and name-sorted under: its `name` attr, else its `title` attr (a recipe
 * keeps its title there, its path being a slug of it), else its `label` (a device's), else the
 * last path segment.
 */
export const nameOf = (node: Node | undefined, path: string): string => {
  const label = [node?.attrs.name, node?.attrs.title, node?.attrs.label].find((value) => typeof value === 'string' && value.trim());
  return typeof label === 'string' ? label : basename(path);
};

/**
 * Fill in `node` and `sortValue` for candidates that arrived without them.
 *
 * Only the timeline source knows a candidate's capture time for free — it came
 * out of the ordering expression. Everything else produced a path (and sometimes
 * an id) and nothing more, so ordering those by time or name means going and
 * getting the node.
 *
 * Two round-trip shapes, because that is what the VFS offers: one batched
 * `getNodesByIds` for everything carrying an id, and parallel `get` calls for
 * the rest — each is a path walk, so they go at once rather than in a loop.
 */
export const hydrateTimes = async (cmd: Command, candidates: Candidate[]): Promise<void> => {
  const byId = candidates.filter((candidate) => !candidate.node && candidate.id);
  if (byId.length > 0) {
    const nodes = await cmd.sys.vfs.getNodesByIds(cmd.access, byId.map((candidate) => candidate.id!));
    for (const candidate of byId) candidate.node = nodes.get(candidate.id!);
  }

  const byPath = candidates.filter((candidate) => !candidate.node);
  if (byPath.length > 0) {
    const resolved = await Promise.all(byPath.map(async (candidate) => {
      try {
        return await cmd.sys.vfs.get(cmd.access, candidate.path);
      } catch {
        // Unreadable or gone: it stays undated and sorts to the end, rather
        // than failing the search.
        return undefined;
      }
    }));
    for (const [index, candidate] of byPath.entries()) candidate.node = resolved[index];
  }

  for (const candidate of candidates) {
    if (candidate.sortValue === undefined) candidate.sortValue = candidate.node ? sortKeyOf(candidate.node) : null;
    if (candidate.takenAt === undefined) candidate.takenAt = candidate.node ? wallClockOf(candidate.node) : null;
    if (candidate.node && candidate.id === undefined) candidate.id = candidate.node.id;
  }
};

/**
 * Order a materialized set by capture time, undated last whichever way it runs.
 *
 * This is what makes `--sort -time` mean the *answer* rather than the page:
 * sorting a page orders only the rows that survived onto it, which across a
 * page boundary is not an order at all.
 *
 * Path breaks ties for the same reason the text source sorts on it: paging
 * re-derives the list, and an unstable order there drops or repeats rows at the
 * boundary.
 */
export const orderByTime = (candidates: Candidate[], dir: 'asc' | 'desc'): Candidate[] => {
  const sign = dir === 'asc' ? 1 : -1;
  return [...candidates].sort((a, b) => {
    if (a.sortValue === b.sortValue) return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    if (!a.sortValue) return 1;
    if (!b.sortValue) return -1;
    return a.sortValue < b.sortValue ? -sign : sign;
  });
};

/**
 * The language the archive is kept in (`CFG_LANGUAGE`), as names are sorted in it: English unless
 * the setting names another they can be. Read as policy, so a change reaches a shell opened before it.
 */
export const nameLanguage = async (cmd: Command): Promise<NameLanguage> => {
  const language = (await readSettings(cmd, cmd.access, { user: false })).CFG_LANGUAGE?.trim();
  return NAME_LANGUAGES.find((known) => known === language) ?? 'en';
};

/**
 * Order a materialized set by `nameOf` in `language`, as the store orders names in it, so a name
 * sort reads the same whichever source answers it; path breaks ties as in `orderByTime`.
 */
const orderByName = (candidates: Candidate[], language: NameLanguage): Candidate[] =>
  candidates
    .map((candidate) => ({ candidate, name: nameOf(candidate.node, candidate.path) }))
    .sort((a, b) => compareText(a.name, b.name, language) || (a.candidate.path < b.candidate.path ? -1 : a.candidate.path > b.candidate.path ? 1 : 0))
    .map(({ candidate }) => candidate);

/** How a materialized list is ordered before it is paged: by capture time either way, or by name. */
export type ListOrder = 'asc' | 'desc' | 'name';

/**
 * Materialize, order and wrap — the shared tail of every source that hands back
 * a list rather than a cursor.
 *
 * `order` undefined leaves the source's own order alone (score for text, path
 * for tag and geo, time for a subject or container), which is what a
 * score-ranked or unsorted search wants.
 */
export const orderedListSource = async (
  cmd: Command,
  name: string,
  items: Candidate[],
  start: number,
  order?: ListOrder,
): Promise<CandidateSource> => {
  if (!order) return listSource(name, items, start);
  await hydrateTimes(cmd, items);
  return listSource(name, order === 'name' ? orderByName(items, await nameLanguage(cmd)) : orderByTime(items, order), start);
};

/**
 * Wraps an already-materialized list as a source, paged by slicing.
 *
 * `items` is always the whole list; `start` is where a cursor says to resume.
 * The index carried on a candidate is its absolute position, since that is what
 * the next cursor is built from.
 */
export const listSource = (name: string, items: Candidate[], start = 0): CandidateSource => {
  let offset = start;
  const indexed = items.map((item, index) => ({ ...item, index }));
  return {
    name,
    items: indexed,
    seek(index: number) {
      offset = index;
    },
    pull(n: number) {
      const page = indexed.slice(offset, offset + n);
      offset += page.length;
      return Promise.resolve(page);
    },
    cursorAt: (candidate) => (candidate.index === undefined ? undefined : String(candidate.index + 1)),
  };
};

/**
 * Each channel's weight in the fusion. A channel's scores are on a scale of its own — a SigLIP2
 * cosine, a text cosine, a name ladder — so hits are only compared within a channel, by rank, and
 * a file's score is the weighted sum of `weight / (RRF_K + rank)` over the channels that found it.
 *
 * Measured on the archive's judged picture queries (ein/core#361) and its known items — a person by
 * name, a file by its name or its description, an album by what it shows (ein/core#524): pictures
 * carry search. Text in a picture (`content`) helps the queries for written words at 0.3 and
 * drowns the pictures at 1. A hand-written description (`authored`) at 0.9 puts the picture it
 * describes into the top 10 from a paraphrase for 11 of 15 judged descriptions, against 8 at 0.3
 * (nDCG@10 0.35 → 0.50). At 1 its best hit ties a picture's rank 1 and pushes descriptions that
 * only name the subject into the picture queries' top 10 (nDCG@10 −0.02); at 0.9 that costs 0.007. A name —
 * exact or a whole-word prefix — is the best answer when there is one: at 1.6 it leads alone what
 * two similarity channels agree on, a picture's and its text's at rank 1 (1.3), and a picture with
 * the name written in it (`CONFIDENT_HIT_WEIGHT`), which it leads too once a picture rank adds to
 * that (`fuseChannels`), and costs the picture queries nothing against 1.
 * An album's pictures (`members`) count for less than a name: an album found by its pictures alone
 * should not tie with a person called what was asked, and at 1 albums fill the picture queries'
 * top 10 (nDCG@10 0.66 → 0.36); an album is found by what it shows under `--kind album`.
 * `subject` is the media of a person, place or camera whose name matched; however much another
 * channel adds to one of them, the subject itself leads it (`fuseChannels`).
 * What a document's text is about (`document`) weighs by how well it matches (`DOCUMENT_FULL`).
 */
const CHANNEL_WEIGHTS: Record<SearchRankChannel, number> = {
  picture: 1,
  content: 0.3,
  document: 1.5,
  authored: 0.9,
  name: 1.6,
  description: 0.3,
  transcript: 0.3,
  members: 0.5,
  subject: 0.7,
};

/**
 * How well a name must match to be what the query means, on the `name` channel's scale: an exact
 * name is 1 and a prefix that ends a word of it 0.8; a prefix inside a word and a substring score
 * below. A name that only starts or contains the query — "fyr" in "fyra.jpg" — counts at
 * `PARTIAL_NAME_WEIGHT`: at full weight it outranked every picture (ein/core#678).
 */
export const CONFIDENT_NAME = 0.75;
const PARTIAL_NAME_WEIGHT = 0.3;

/**
 * A hit its provider marks `confident` counts almost as a name does, whatever its channel: a
 * transcript that says what was asked is the recording meant (ein/core#524), and a picture with the
 * word written in it is the one asked for, ahead of those the similarities found (ein/core#664).
 * Just under a name: a person called what was asked leads the pictures with their name on them,
 * whatever else found those pictures (`fuseChannels`).
 */
const CONFIDENT_HIT_WEIGHT = 1.5;

/**
 * Where a `document` hit reaches its channel's weight, on its scale (0 at the text space's floor, 1
 * at its strict level); below, its weight falls in step with its score, to nothing at the floor. A
 * document's rank says little on its own: an archive holds few, and the best of them for a query
 * about a picture is often a stray text file just above the floor. At the full weight from the
 * floor, such files led 5 of 47 judged picture queries (ein/core#1729, nDCG@10 −0.016); at
 * 0.3, as `content`, none of 20 questions about invented household paperwork had its document in the
 * top 10. Rising to 1.5 by half way to the strict level, the paperwork's document came first for 13
 * of the 20 and in the top 10 for 16, and two picture queries had a document in theirs (−0.004).
 */
const DOCUMENT_FULL = 0.5;

/** The constant from the original RRF paper, which every engine that ships RRF defaults to. */
const RRF_K = 60;

const PROVIDER_CHANNELS = new Set<string>(
  ['name', 'description', 'authored', 'content', 'document', 'transcript', 'picture', 'members'] satisfies SearchChannel[],
);

/** One channel's hits, best score per path. */
export type ChannelHits = Map<string, { score: number; atSeconds?: number; confident?: boolean }>;

/**
 * Rank 1 for the best score; path breaks ties, so the ranks are the same on every page. The paths
 * in `ahead` rank before every other, by score among themselves.
 */
export const rankChannel = (hits: ChannelHits, ahead: ReadonlySet<string> = new Set()): Map<string, number> =>
  new Map(
    [...hits]
      .sort((a, b) => Number(ahead.has(b[0])) - Number(ahead.has(a[0])) || b[1].score - a[1].score || a[0].localeCompare(b[0]))
      .map(([path], index) => [path, index + 1]),
  );

/** Whether `name` holds `word` whole, not inside a longer word or number. */
const carriesWord = (name: string, word: string): boolean => {
  const edge = /[\p{L}\p{N}]/u;
  const lower = name.toLowerCase();
  for (let at = lower.indexOf(word.toLowerCase()); at >= 0; at = lower.indexOf(word.toLowerCase(), at + 1)) {
    if (!edge.test(name[at - 1] ?? '') && !edge.test(name[at + word.length] ?? '')) return true;
  }
  return false;
};

/**
 * A hit's weight in the fusion: its channel's, but a partial name's less, a confident hit's more, and
 * a document's by how well it matches (`DOCUMENT_FULL`).
 */
const hitWeight = (channel: SearchRankChannel, hit: { score: number; confident?: boolean } | undefined): number => {
  if (channel === 'name' && hit && hit.score < CONFIDENT_NAME) return PARTIAL_NAME_WEIGHT;
  if (hit?.confident) return CONFIDENT_HIT_WEIGHT;
  if (channel === 'document' && hit) return CHANNEL_WEIGHTS.document * Math.min(1, Math.max(0, hit.score / DOCUMENT_FULL));
  return CHANNEL_WEIGHTS[channel];
};

/** The `subject` channel: each medium's rank, and each subject's media by path. */
export type SubjectHits = { ranks: Map<string, number>; media: Map<string, string[]> };

/**
 * Weighted reciprocal-rank fusion of `ranks` into the candidates' `score`, scaled so the best is 1,
 * and each candidate's `channels`. Ordered by score, then path. `hits` are the providers' hits by
 * channel, whose scores and `confident` say a hit's weight (`hitWeight`).
 *
 * A subject in `subjects` scores just above the best of its media: the query named it, and a
 * medium another channel also found would otherwise lead it on the `subject` weight it owes to it.
 *
 * A confident name leads every file whose weight comes from a confident hit on another channel —
 * the name written in a picture, said in a recording — whatever else found that file: the names
 * are all raised by the one amount that puts the lowest of them just above the best of those
 * files, which keeps the order within each.
 */
export const fuseChannels = (
  byPath: Map<string, Candidate>,
  ranks: Map<SearchRankChannel, Map<string, number>>,
  hits: ReadonlyMap<SearchChannel, ChannelHits> = new Map(),
  subjects: ReadonlyMap<string, readonly string[]> = new Map(),
): Candidate[] => {
  for (const candidate of byPath.values()) {
    candidate.score = 0;
    candidate.channels = {};
  }
  for (const [channel, ranked] of ranks) {
    for (const [path, rank] of ranked) {
      const candidate = byPath.get(path);
      if (!candidate) continue;
      const weight = hitWeight(channel, channel === 'subject' ? undefined : hits.get(channel)?.get(path));
      candidate.score += weight / (RRF_K + rank);
      candidate.channels![channel] = rank;
    }
  }
  for (const [path, media] of subjects) {
    const subject = byPath.get(path);
    if (!subject) continue;
    const best = Math.max(0, ...media.flatMap((medium) => medium === path ? [] : byPath.get(medium)?.score ?? []));
    if (best >= subject.score) subject.score = best * (1 + 1e-9);
  }
  const named = [...byPath.values()].filter((candidate) => (hits.get('name')?.get(candidate.path)?.score ?? 0) >= CONFIDENT_NAME);
  const written = [...byPath.values()].filter((candidate) =>
    !named.includes(candidate) &&
    Object.keys(candidate.channels!).some((channel) => channel !== 'name' && hits.get(channel as SearchChannel)?.get(candidate.path)?.confident)
  );
  const lift = Math.max(0, ...written.map((candidate) => candidate.score)) * (1 + 1e-9) - Math.min(...named.map((candidate) => candidate.score));
  if (lift > 0) { for (const candidate of named) candidate.score += lift; }
  const best = Math.max(0, ...[...byPath.values()].map((candidate) => candidate.score));
  if (best > 0) { for (const candidate of byPath.values()) candidate.score /= best; }
  return [...byPath.values()].sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
};

/**
 * How long a provider's answer is kept for the next page of the same search, while the VFS announces
 * no change. A change of any node drops every kept answer, so what is kept is never staler than the
 * VFS's own events; one it never announced is seen after this long at most.
 */
const ANSWER_KEEP_MS = 60_000;
/** At most this many answers are kept; the oldest goes first. */
const ANSWER_KEEP_MAX = 32;

type ProviderOutput = Awaited<ReturnType<Command['execute']>>;

/** A provider's answer, settled or in flight, and the command whose run it is. */
type KeptAnswer = { at: number; owner: Command; output: Promise<ProviderOutput> };

/** The answers kept for one VFS, and whether its changes are watched: one that announces none keeps a run only while it runs. */
type KeptAnswers = { watched: Promise<boolean>; answers: Map<string, KeptAnswer> };

const keptAnswers = new WeakMap<ModuleVFS, KeptAnswers>();

/** The answers kept for `vfs`, emptied whenever it announces a change. */
const answersFor = async (vfs: ModuleVFS): Promise<{ answers: Map<string, KeptAnswer>; watched: boolean }> => {
  let kept = keptAnswers.get(vfs);
  if (!kept) {
    const answers = new Map<string, KeptAnswer>();
    const watched = vfs.subscribe
      ? vfs.subscribe(() => ADMIN_ACCESS, () => answers.clear(), { eventTypes: ['created', 'updated', 'moved', 'deleted'] }).then(() => true)
      : Promise.resolve(false);
    keptAnswers.set(vfs, kept = { watched, answers });
  }
  return { answers: kept.answers, watched: await kept.watched };
};

/** Who runs a provider and which one runs: callers whose answers may differ by what they can read or write, or by PATH, never share one. */
export const runnerKey = (cmd: Command): string => {
  const { uid, gid, gids, adminGids, admin, elevated, seesHidden, link, showAs } = cmd.access;
  return JSON.stringify([
    uid,
    gid,
    [...gids].sort(),
    [...adminGids ?? []].sort(),
    admin === true,
    elevated === true,
    seesHidden === true,
    link?.id ?? null,
    showAs ?? null,
    cmd.env.PATH ?? '',
  ]);
};

/**
 * `cmd.execute(line)`, shared with every caller that runs the same line as the same reader: the
 * media page asks for a query's hits and its facets at once, which are the same provider runs, and
 * its next page asks again (ein/core#1077). A run is tied to the command that started it; a caller
 * that was waiting on it when that command was interrupted runs the line itself. A failed run is
 * not kept.
 */
const sharedExecute = async (cmd: Command, line: string): Promise<ProviderOutput> => {
  const { answers, watched } = await answersFor(cmd.sys.vfs);
  const key = `${runnerKey(cmd)}\n${line}`;
  for (;;) {
    const now = Date.now();
    for (const [old, entry] of answers) if (now - entry.at > ANSWER_KEEP_MS) answers.delete(old);
    let entry = answers.get(key);
    if (!entry) {
      const started: KeptAnswer = { at: now, owner: cmd, output: cmd.execute(line) };
      entry = started;
      answers.set(key, started);
      if (answers.size > ANSWER_KEEP_MAX) answers.delete(answers.keys().next().value!);
      started.output.then((output) => {
        if ((output.code !== 0 || !watched) && answers.get(key) === started) answers.delete(key);
      }, () => {
        if (answers.get(key) === started) answers.delete(key);
      });
    }
    const owner = entry.owner;
    try {
      const output = await entry.output;
      if (output.code !== 0 && owner !== cmd && owner.interrupted && !cmd.interrupted) continue;
      return output;
    } catch (error) {
      if (owner !== cmd && owner.interrupted && !cmd.interrupted) continue;
      throw error;
    }
  }
};

/**
 * Text search: fans the question out to the `search-*` providers on PATH and fuses what they found
 * by rank, channel by channel (`fuseChannels`). `question` is what each is asked, as shell words:
 * the quoted query, or `--like <path>` for the pictures that look like one.
 *
 * Providers are not cursorable, so this pulls a single generous page and then
 * reports exhaustion. That is why text ranks first as a driver — it has a hard
 * ceiling, and using it as a predicate instead would mean re-running every
 * provider per candidate.
 *
 * `start` resumes inside that one page. Each provider's answer is shared with
 * the searches asking the same at once and kept for the next page until the VFS
 * changes (`sharedExecute`); a page whose answers were dropped runs them again,
 * which only works because the ranking is deterministic: every rank and the
 * final order break ties by path.
 *
 * `order` re-orders the whole ranked set by capture time or name instead.
 * Providers report an `id` where they have one, so that reordering is usually one
 * batched node load rather than a walk per hit.
 *
 * `capped`: a provider said it had more than it answered, so the ranked set is a prefix of the real one.
 */
export const textSource = async (
  cmd: Command,
  question: string,
  providers: string[],
  limit: number,
  start = 0,
  order?: ListOrder,
  opts: {
    /**
     * Ranks more hits in the `subject` channel, from the `name` channel's hits and ranks; it adds
     * the candidates it ranks to `byPath`, and says which subject each came from.
     */
    expand?: (byPath: Map<string, Candidate>, names: ChannelHits, nameRanks: Map<string, number>) => Promise<SubjectHits>;
    /** Rank inside these files: the ids file, and which providers take `--within`. */
    within?: { path: string; providers: ReadonlySet<string> };
    /** Leave out what lies under these directories, at the providers that take `--not-within`. */
    notWithin?: { roots: readonly string[]; providers: ReadonlySet<string> };
    /** The providers whose hits are kept in an unlisted tree: their candidates are marked `anywhere`. */
    unlisted?: ReadonlySet<string>;
    /**
     * The one date the search asks for, which `question` does not hold. A `name` hit whose name
     * carries it is named by the words and the date together: it ranks ahead of the names that
     * match only the words, and is marked `namesDate`.
     */
    date?: string;
  } = {},
): Promise<CandidateSource & { capped: boolean }> => {
  const byPath = new Map<string, Candidate>();
  const channels = new Map<SearchChannel, ChannelHits>();
  const namesDate = new Set<string>();

  // Providers are independent read-only subshells, so fan them out at once
  // rather than paying each one's latency back to back.
  const startedAt = Date.now();
  const outputs = await Promise.all(
    providers.map(async (provider) => {
      const within = opts.within?.providers.has(provider) ? ` --within ${shq(opts.within.path)}` : '';
      const notWithin = opts.notWithin?.providers.has(provider) ? opts.notWithin.roots.map((root) => ` --not-within ${shq(root)}`).join('') : '';
      const output = await sharedExecute(cmd, `JSON_OUTPUT=1 ${provider} ${question} -l ${limit}${within}${notWithin}`);
      // `SEARCH_TRACE=1`: which provider the fan-out waited for.
      if (cmd.env.SEARCH_TRACE) await cmd.writeError(`text: ${provider} ${Date.now() - startedAt}ms\n`);
      return { provider, output };
    }),
  );

  const warnings = new Set<string>();
  let capped = false;
  for (const { provider, output: result } of outputs) {
    for (const line of result.stderr.split('\n')) {
      if (line.trim()) warnings.add(line.trim());
    }
    if (result.code !== 0) continue;

    try {
      const parsed = JSON.parse(result.stdout);
      if (!Array.isArray(parsed?.results)) continue;
      if (parsed.truncated === true) capped = true;
      for (const hit of parsed.results) {
        const path = typeof hit?.path === 'string' ? hit.path : '';
        if (!path) continue;
        if (!PROVIDER_CHANNELS.has(hit?.channel)) {
          warnings.add(`${provider}: a hit in no known channel (${JSON.stringify(hit?.channel ?? null)})`);
          continue;
        }
        const channel = hit.channel as SearchChannel;
        const score = typeof hit?.score === 'number' ? hit.score : 0;
        // Providers hand back the node they matched, so an id (and sometimes a
        // capture time) costs them nothing and saves a lookup here.
        const id = typeof hit?.id === 'string' ? hit.id : undefined;
        // Both halves of the time, when the provider knows them: the wall clock to show and
        // the instant to order by. A provider that only knows one leaves the other to `enrich`.
        const takenAt = typeof hit?.takenAt === 'string' ? hit.takenAt : undefined;
        const takenAtUtc = typeof hit?.takenAtUtc === 'string' ? hit.takenAtUtc : undefined;
        const atSeconds = typeof hit?.atSeconds === 'number' ? hit.atSeconds : undefined;
        const confident = hit?.confident === true;

        // Two providers can answer the same channel (media and document both read a file's text);
        // within a channel the scales agree, so the better score is the file's.
        const hits = channels.get(channel) ?? new Map();
        channels.set(channel, hits);
        const before = hits.get(path);
        if (!before || score > before.score) hits.set(path, { score, ...(atSeconds !== undefined ? { atSeconds } : {}), ...(confident ? { confident } : {}) });
        if (channel === 'name' && opts.date !== undefined && typeof hit?.name === 'string' && carriesWord(hit.name, opts.date)) namesDate.add(path);

        const anywhere = opts.unlisted?.has(provider) === true;
        const existing = byPath.get(path);
        if (!existing) {
          byPath.set(path, {
            path,
            score: 0,
            ...(anywhere ? { anywhere } : {}),
            ...(id ? { id } : {}),
            ...(typeof hit?.type === 'string' ? { type: hit.type } : {}),
            ...(takenAtUtc ? { sortValue: takenAtUtc } : {}),
            ...(takenAt ? { takenAt } : {}),
          });
        } else {
          if (anywhere) existing.anywhere = true;
          existing.id ??= id;
          if (existing.sortValue === undefined && takenAtUtc) existing.sortValue = takenAtUtc;
          if (existing.takenAt === undefined && takenAt) existing.takenAt = takenAt;
        }
      }
    } catch {
      // A provider that writes non-JSON on this path is skipped rather than
      // failing the whole search.
    }
  }

  const ranks = new Map<SearchRankChannel, Map<string, number>>(
    [...channels].map(([channel, hits]) => [channel, rankChannel(hits, channel === 'name' ? namesDate : undefined)]),
  );
  for (const path of namesDate) byPath.get(path)!.namesDate = true;
  // A subject the query named brings its media with it — see `expandSubjectHits`.
  let subjectMedia = new Map<string, string[]>();
  if (opts.expand) {
    const subject = await opts.expand(byPath, channels.get('name') ?? new Map(), ranks.get('name') ?? new Map());
    if (subject.ranks.size > 0) ranks.set('subject', subject.ranks);
    subjectMedia = subject.media;
  }

  // Where in a recording the words are, when what was said is one of the reasons it matched.
  for (const [path, hit] of channels.get('transcript') ?? []) {
    const candidate = byPath.get(path);
    if (candidate && hit.atSeconds !== undefined) candidate.atSeconds = hit.atSeconds;
  }

  const items = fuseChannels(byPath, ranks, channels, subjectMedia);
  const source = await orderedListSource(cmd, 'text', items, start, order);
  return { ...source, capped, ...(warnings.size > 0 ? { warnings: [...warnings] } : {}) };
};

/**
 * A set of media ids, written where a command run by `search` can read them: a person's pictures
 * are thousands of ids, too many for a command line. `/tmp` is a memory mount; the caller removes
 * the file once the command has answered.
 */
export const writeIdFile = async (cmd: Command, ids: NodeId[]): Promise<string> => {
  const name = `search-ids-${crypto.randomUUID()}.json`;
  await cmd.sys.vfs.create(cmd.access, 'file', TEMP_PATH, name, { attrs: { name, mimetype: 'application/json' } });
  const path = `${TEMP_PATH}/${name}`;
  const handle = await cmd.sys.vfs.open(cmd.access, path, { mode: 'w' });
  try {
    await handle.write(new TextEncoder().encode(JSON.stringify(ids)));
  } finally {
    await handle.close();
  }
  return path;
};

/** How many rows one query of `labeledNodes` asks for. */
const LABELED_PAGE = 1000;

/**
 * The nodes carrying every one of `labels` in `attrs.labels`, which is what a label is: the links
 * under the tags root only index it for browsing, and the facets count the same attr.
 */
const labeledNodes = async (cmd: Command, labels: string[]): Promise<Candidate[]> => {
  if (labels.length === 0) return [];
  // `exists` for the index partial on the attr (`labels_time`): the planner cannot see it in `has`.
  const where: AttrCondition[] = [{ ref: 'labels', op: 'exists' }, ...labels.map((label): AttrCondition => ({ ref: 'labels', op: 'has', value: label }))];
  const found: Candidate[] = [];
  let after: NodeQueryCursor | undefined;
  for (;;) {
    const rows = await cmd.sys.vfs.query(cmd.access, { where, after, limit: LABELED_PAGE });
    found.push(...rows.map((row) => ({ path: row.absPath, score: 1, node: row.node, id: row.id })));
    if (rows.length < LABELED_PAGE) return found;
    after = { value: rows[rows.length - 1].sortValue, id: rows[rows.length - 1].id };
  }
};

/** Paths of the nodes carrying every one of `labels`. */
export const taggedPaths = async (cmd: Command, labels: string[]): Promise<Set<string>> => new Set((await labeledNodes(cmd, labels)).map((candidate) => candidate.path));

export const tagSource = async (cmd: Command, tags: string[], offset: number, order?: ListOrder): Promise<CandidateSource> => {
  const items = (await labeledNodes(cmd, tags)).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return orderedListSource(cmd, 'tag', items, offset, order);
};

/**
 * Region search: one wide bbox scan through the position registry, then exact
 * refinement in JS.
 *
 * `findWithin` returns ids and is neither access-filtered nor sorted before it
 * truncates, so the scan limit is deliberately large and access is enforced
 * later, when the candidate's node is loaded.
 *
 * A hit is a position, and what it found is the position's parent: a file for
 * its GPS point (`<file>/position`), a location for its shape (`<location>/position`).
 */
export const geoSource = async (
  cmd: Command,
  region: Region,
  scanLimit: number,
  offset: number,
  order?: ListOrder,
): Promise<CandidateSource> => {
  const hits = await cmd.sys.vfs.findWithin(cmd.access, region.bounds, scanLimit);

  // Refine before resolving: exact containment is arithmetic, path resolution
  // is I/O, so there is no point resolving points the region rejects.
  const inside = hits.filter((hit) => regionContains(region, hit.lat, hit.lng));

  // One batched resolution for every surviving hit; one at a time, a region
  // search would take tens of seconds.
  const resolved = await cmd.sys.vfs.resolveIdEntries(cmd.access, inside.map((hit) => hit.id));

  const points = new Map<string, { lat: number; lng: number }>();
  const fileIds = new Map<string, string>();
  const paths = new Set<string>();

  for (const hit of inside) {
    for (const entry of resolved.get(hit.id) ?? []) {
      // The position's parent is the hit, and the hierarchy walk already named it.
      const path = entry.path.slice(0, entry.path.lastIndexOf('/')) || '/';
      paths.add(path);
      points.set(path, { lat: hit.lat, lng: hit.lng });
      fileIds.set(path, entry.parentId);
    }
  }

  return orderedListSource(
    cmd,
    'geo',
    [...paths].sort().map((path) => ({ path, score: 1, point: points.get(path), id: fileIds.get(path) })),
    offset,
    order,
  );
};

/**
 * Timeline: the indexed attr query, and the only source with true keyset
 * paging. Time and (where expressible) kind are pushed into the store here
 * rather than filtered afterwards. It reads in `order` — capture time, or name —
 * or in node id order when there is none.
 */
export const timelineSource = (
  cmd: Command,
  opts: {
    types?: NodeType[];
    where: AttrCondition[];
    /** Only nodes this user created; a node-column filter, see `NodeQuery.birthUid`. */
    birthUid?: UserId;
    /** Only hidden nodes; a node-column filter, see `NodeQuery.hidden`. */
    hidden?: boolean;
    /** Only nodes in the tree under this path; see `NodeQuery.within`. */
    within?: string;
    /** Leave out the nodes in the trees under these paths; see `NodeQuery.notWithin`. */
    notWithin?: string[];
    order: NodeQueryOrder | undefined;
    after?: NodeQueryCursor;
    /**
     * Start the list at this date bound instead of at the end — `--at`.
     *
     * A keyset source has no index to seek to, so the seek is expressed the only
     * way an ordered store can express it: as another bound on the ordering
     * attr, in the direction the list runs. Reading newest-first that is
     * "older than", reading oldest-first it is "at or after".
     */
    at?: string;
    /**
     * Follow the ordered rows with matches that have no ordering value.
     *
     * The store leaves those out of an ordered query, and a list must not lose
     * them for it: a device page is a membership view, not only a timeline, so
     * suppressing a scanner's false capture date must not make the linked file
     * disappear, and a name sort still lists a place that has no name. The
     * conditions remain in both indexed queries; only the second phase drops
     * `orderBy` and asks explicitly for the missing value.
     */
    includeUnordered?: boolean;
  },
): CandidateSource => {
  let after = opts.after;
  /** The ordering attr whose missing rows follow the ordered ones, when they do. */
  const thenMissing = opts.includeUnordered ? opts.order?.ref : undefined;
  let phase: 'ordered' | 'unordered' = thenMissing !== undefined && after?.value === null ? 'unordered' : 'ordered';
  let exhausted = false;

  // Applied once, into the same condition list the time window uses — a cursor
  // then continues from wherever the seek landed, without the two fighting.
  const where = opts.at === undefined || !opts.order
    ? opts.where
    : [...opts.where, { ref: opts.order.ref, op: opts.order.dir === 'asc' ? 'gte' : 'lt', value: opts.at } as AttrCondition];

  return {
    name: 'timeline',
    async pull(n: number) {
      if (exhausted) return [];

      const candidates: Candidate[] = [];
      while (candidates.length < n && !exhausted) {
        const unordered = phase === 'unordered';
        const asked = n - candidates.length;
        const rows = await cmd.sys.vfs.query(cmd.access, {
          types: opts.types,
          birthUid: opts.birthUid,
          ...(opts.hidden ? { hidden: true } : {}),
          within: opts.within,
          ...(opts.notWithin?.length ? { notWithin: opts.notWithin } : {}),
          where: unordered ? [...opts.where, { ref: thenMissing!, op: 'missing' }] : where,
          orderBy: unordered ? undefined : opts.order,
          after,
          limit: asked,
        });

        if (rows.length > 0) {
          const last = rows[rows.length - 1];
          after = { value: last.sortValue, id: last.id };
          candidates.push(...rows.map((row) => ({
            path: row.absPath,
            score: 1,
            node: row.node,
            sortValue: row.sortValue,
            takenAt: wallClockOf(row.node),
            id: row.id,
          })));
        }

        // `query` answers fewer rows than it was asked for only when none are left.
        if (rows.length < asked) {
          if (!unordered && thenMissing !== undefined) {
            phase = 'unordered';
            after = undefined;
            continue;
          }
          exhausted = true;
        }
      }

      return candidates;
    },
    // `,` separates: a ULID never contains one, and it needs no shell quoting.
    cursorAt: (candidate) => (candidate.id === undefined ? undefined : `${candidate.id},${candidate.sortValue ?? ''}`),
  };
};

/** Inverse of `timelineSource`'s cursor encoding. */
export const parseTimelineCursor = (raw: string): NodeQueryCursor | undefined => {
  const sep = raw.indexOf(',');
  if (sep < 0) return undefined;
  return { id: raw.slice(0, sep), value: raw.slice(sep + 1) || null };
};
