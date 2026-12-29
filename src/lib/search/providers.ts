/**
 * The text providers of `search`: which `search-*` commands on the caller's `PATH` say, asked
 * `--kinds`, that they find something, and what.
 */

import type { Command } from '../../managers/exec/command.ts';
import { commandsNamed, lookupCommandPath } from '../../managers/shell/command-lookup.ts';
import { answersForAll, runShared } from './run-for-all.ts';
import { isKind, type Kind } from './filters.ts';

/** What a `search-*` command answers to `--kinds`. One that names no kind is not a provider. */
type ProviderAnswer = {
  /** What it can return. */
  kinds: Kind[];
  /** It ranks inside a given set of ids (its own `--within`, the file `writeIdFile` writes). */
  within: boolean;
  /**
   * It leaves out what lies under a directory (its own `--not-within`, given once per unlisted
   * tree), so those trees do not use up its hits.
   */
  notWithin: boolean;
  /**
   * Its kinds are found wherever they are, unlisted trees included: a module's content kept in an
   * unlisted tree so that its pictures stay out of the library's views, while the content itself is
   * what a search names.
   */
  unlisted: boolean;
  /** It ranks by likeness to a picture or a label (`--like`). */
  like: boolean;
  /** It ranks by likeness to a label only: a `--like` of a tag directory. */
  likeLabel: boolean;
};

/**
 * A provider by its command's name, and what it answered. `sharedPath` is where its command is when
 * what it finds may be shared between callers (`answersForAll`): run it there, with `runForAll`.
 */
export type Provider = ProviderAnswer & { name: string; sharedPath?: string };

/**
 * What core's and the modules' `search-*` commands in TypeScript answered, by the command's path,
 * for every caller and as long as the process runs: a search per keystroke cannot ask them all each
 * time. One that answered without kinds is kept too, and not asked again.
 */
const sharedAnswers = new Map<string, ProviderAnswer>();

/** The answer in what a `--kinds` run wrote, or `undefined` when it wrote none. */
const readAnswer = (ran: { code: number; stdout: string }): ProviderAnswer | undefined => {
  if (ran.code !== 0) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(ran.stdout);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  return {
    kinds: Array.isArray(parsed.kinds) ? parsed.kinds.filter((kind: unknown): kind is Kind => typeof kind === 'string' && isKind(kind)) : [],
    within: parsed.within === true,
    notWithin: parsed.notWithin === true,
    unlisted: parsed.unlisted === true,
    like: parsed.like === true,
    likeLabel: parsed.likeLabel === true,
  };
};

/**
 * What `name` answers to `--kinds`, or `undefined` when it gives no answer. Only an answer that
 * holds for everyone (`answersForAll`) is kept; any other command is asked each time.
 * A probe that failed or was hung up with its search says nothing lasting, and is asked again.
 */
const answerOf = async (cmd: Command, name: string): Promise<ProviderAnswer & { sharedPath?: string } | undefined> => {
  const path = await lookupCommandPath(cmd.sys.vfs, cmd.access, cmd.env.PATH ?? '', name);
  if (!path) return undefined;
  const kept = sharedAnswers.get(path);
  if (kept) return { ...kept, sharedPath: path };
  if (!await answersForAll(cmd, path)) return readAnswer(await cmd.execute(`JSON_OUTPUT=1 ${name} --kinds`));

  const { HOME: _home, USER: _user, ...deployed } = cmd.launchEnv;
  const answer = readAnswer(await runShared(cmd, path, '--kinds', deployed));
  if (cmd.interrupted) return undefined;
  if (!answer) return undefined;
  sharedAnswers.set(path, answer);
  return { ...answer, sharedPath: path };
};

/** Every `search-*` command on the caller's `PATH`, provider or not. */
export const searchCommands = (cmd: Command): Promise<string[]> => commandsNamed(cmd.sys.vfs, cmd.access, cmd.env.PATH ?? '', 'search-');

/**
 * The providers among `names` worth asking for this kind set: all of them without `kinds`, else
 * those that can contribute, so that `search x --kind photo` does not wait for `search-people`
 * to return nothing usable. The names are probed all at once.
 */
export const providersFor = async (cmd: Command, names: string[], kinds: Kind[]): Promise<Provider[]> => {
  const wanted = new Set(kinds);
  const providers = await Promise.all(names.map(async (name) => {
    const answer = await answerOf(cmd, name);
    return answer && { name, ...answer };
  }));
  return providers.filter((provider): provider is Provider =>
    provider !== undefined && provider.kinds.length > 0 && (wanted.size === 0 || provider.kinds.some((kind) => wanted.has(kind)))
  );
};
