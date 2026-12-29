/**
 * The text source of `search`: what the `search-*` providers find for the words, fused by rank, and
 * their answers kept for the next page. Apart from `sources.ts`, which is part of the module
 * contract: asking a provider needs the shell.
 */

import type { Command } from '../../managers/exec/command.ts';
import type { ModuleVFS } from '../../vfs/node-vfs.ts';
import { ADMIN_ACCESS } from '../access/constants.ts';
import type { SearchChannel, SearchRankChannel } from '../api/search.ts';
import { shq } from '../shell-quote/mod.ts';
import type { Provider } from './providers.ts';
import { passedOnKey, runForAll } from './run-for-all.ts';
import {
  type Candidate,
  type CandidateSource,
  type ChannelHits,
  fuseChannels,
  type ListOrder,
  orderedListSource,
  rankChannel,
  runnerKey,
  type SubjectHits,
} from './sources.ts';

const PROVIDER_CHANNELS = new Set<string>(
  ['name', 'description', 'authored', 'content', 'document', 'transcript', 'picture', 'members'] satisfies SearchChannel[],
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
 * How long a provider's answer is kept for the next page of the same search, while the VFS announces
 * no change. A change of any node drops every kept answer, so what is kept is never staler than the
 * VFS's own events; one it never announced is seen after this long at most.
 */
const ANSWER_KEEP_MS = 60_000;

/** At most this many answers are kept; the oldest goes first. */
const ANSWER_KEEP_MAX = 32;

type ProviderOutput = Awaited<ReturnType<Command['execute']>>;

/** What `textSource` needs to know of a provider to ask it. */
type TextProvider = Pick<Provider, 'name' | 'sharedPath'>;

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

/**
 * What the provider answers to `args`. That of one with a `sharedPath` is shared with every caller
 * that asks the same as the same reader, and run out of reach of the caller's shell (`runForAll`): the
 * media page asks for a query's hits and its facets at once, which are the same provider runs, and
 * its next page asks again (ein/core#1077). A run is tied to the command that started it; a caller
 * that was waiting on it when that command was interrupted asks for itself. A failed run is
 * not kept. Any other provider runs in the caller's shell, for this search alone.
 */
const askProvider = async (cmd: Command, { name, sharedPath }: TextProvider, args: string): Promise<ProviderOutput> => {
  if (sharedPath === undefined) return await cmd.execute(`JSON_OUTPUT=1 ${name} ${args}`);
  const { answers, watched } = await answersFor(cmd.sys.vfs);
  const key = `${runnerKey(cmd)}\n${passedOnKey(cmd)}\n${sharedPath}\n${args}`;
  for (;;) {
    const now = Date.now();
    for (const [old, entry] of answers) if (now - entry.at > ANSWER_KEEP_MS) answers.delete(old);
    let entry = answers.get(key);
    if (!entry) {
      const started: KeptAnswer = { at: now, owner: cmd, output: runForAll(cmd, sharedPath, args) };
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
 * changes (`askProvider`); a page whose answers were dropped runs them again,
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
  providers: TextProvider[],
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
    providers.map(async (asked) => {
      const provider = asked.name;
      const within = opts.within?.providers.has(provider) ? ` --within ${shq(opts.within.path)}` : '';
      const notWithin = opts.notWithin?.providers.has(provider) ? opts.notWithin.roots.map((root) => ` --not-within ${shq(root)}`).join('') : '';
      const output = await askProvider(cmd, asked, `${question} -l ${limit}${within}${notWithin}`);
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
