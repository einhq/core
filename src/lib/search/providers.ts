/**
 * The text providers of `search`: which `search-*` commands on the caller's `PATH` say, asked
 * `--kinds`, that they find something, and what.
 */

import { dirname } from '@std/path';
import { ExecContext } from '@ein/bash-executor';
import type { Command } from '../../managers/exec/command.ts';
import { commandsNamed, isSharedDir, lookupCommandPath } from '../../managers/shell/command-lookup.ts';
import { NODE_TYPE_COMMAND } from '../../vfs/types/command.ts';
import { BIN_PATH, CORE_BIN_PATH } from '../paths.ts';
import { shq } from '../shell-quote/mod.ts';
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

/** A provider by its command's name, and what it answered. */
export type Provider = ProviderAnswer & { name: string };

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
 * Whether the command at `path` answers the same whoever asks: core's, or a module's `#!ts`. A
 * script in bash runs in the caller's shell, whose builtins they may have turned off (`enable -n`),
 * and a command outside the shared directories is the caller's own.
 */
const answersForAll = async (cmd: Command, path: string): Promise<boolean> => {
  if (!isSharedDir(dirname(path))) return false;
  try {
    if ((await cmd.sys.vfs.get(cmd.access, path)).type === NODE_TYPE_COMMAND) return true;
    const handle = await cmd.sys.vfs.open(cmd.access, path, { mode: 'r' });
    try {
      return /^#!ts\r?\n/.test(new TextDecoder().decode(await handle.read(6)));
    } finally {
      await handle.close();
    }
  } catch {
    // Closed to the caller: running it says so.
    return false;
  }
};

/**
 * Ask the command at `path` by that path, with none of the caller's functions, aliases, variables
 * or `PATH`, which would otherwise decide an answer kept for everyone.
 */
const askForAll = async (cmd: Command, path: string): Promise<{ code: number; stdout: string }> => {
  const { ctx: callers, tty } = cmd.opts;
  const ctx = new ExecContext();
  ctx.setEnv({ ...tty.launchEnv, PATH: [dirname(path), CORE_BIN_PATH, BIN_PATH].join(':'), JSON_OUTPUT: '1' });
  ctx.setCwd('/');
  ctx.setHostData(callers.getHostData());
  ctx.redirectStdin(callers.getStdin());
  ctx.redirectStdout(callers.getStdout());
  ctx.redirectStderr(callers.getStderr());
  return await tty.runAndCapture(`${shq(path)} --kinds`, ctx, { signal: cmd.interruptSignal });
};

/**
 * What `name` answers to `--kinds`, or `undefined` when it gives no answer. Only an answer that
 * holds for everyone (`answersForAll`) is kept; any other command is asked each time.
 * A probe that failed or was hung up with its search says nothing lasting, and is asked again.
 */
const answerOf = async (cmd: Command, name: string): Promise<ProviderAnswer | undefined> => {
  const path = await lookupCommandPath(cmd.sys.vfs, cmd.access, cmd.env.PATH ?? '', name);
  if (!path) return undefined;
  const kept = sharedAnswers.get(path);
  if (kept) return kept;
  if (!await answersForAll(cmd, path)) return readAnswer(await cmd.execute(`JSON_OUTPUT=1 ${name} --kinds`));

  const answer = readAnswer(await askForAll(cmd, path));
  if (cmd.interrupted) return undefined;
  if (answer) sharedAnswers.set(path, answer);
  return answer;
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
