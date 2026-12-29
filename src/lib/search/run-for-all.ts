/**
 * Running a command whose answer is kept for other callers too, so that nothing in the shell of the
 * caller who happens to run it decides what the others are answered.
 */

import { dirname } from '@std/path';
import { ExecContext } from '@ein/bash-executor';
import type { Command } from '../../managers/exec/command.ts';
import { isSharedDir } from '../../managers/shell/command-lookup.ts';
import { NODE_TYPE_COMMAND } from '../../vfs/types/command.ts';
import { withoutSettings } from '../config/registry.ts';
import { BIN_PATH, CORE_BIN_PATH } from '../paths.ts';
import { shq } from '../shell-quote/mod.ts';

/**
 * Whether the command at `path` answers the same whoever asks: core's, or a module's `#!ts`. A
 * script in bash runs in the caller's shell, whose builtins they may have turned off (`enable -n`),
 * and a command outside the shared directories is the caller's own.
 */
export const answersForAll = async (cmd: Command, path: string): Promise<boolean> => {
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

/** The caller's variables a shared run is given: the settings, and `SEARCH_TRACE`. */
const passedOn = (env: Record<string, string>): Record<string, string> => {
  const others = withoutSettings(env);
  return Object.fromEntries(Object.entries(env).filter(([key]) => !(key in others) || key === 'SEARCH_TRACE'));
};

/** What of the caller's environment reaches a run of `runForAll`: only callers alike in it may share one. */
export const passedOnKey = (cmd: Command): string => JSON.stringify(Object.entries(passedOn(cmd.env)).sort(([a], [b]) => a < b ? -1 : 1));

/**
 * Run the command at `path` by that path with `args`, shell words, for an answer that others are
 * given too: in `/`, with none of the caller's functions, aliases or variables but `env`, and of
 * their `PATH` only core's and the modules' directories.
 */
export const runShared = async (cmd: Command, path: string, args: string, env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> => {
  const { ctx: callers, tty } = cmd.opts;
  const ctx = new ExecContext();
  // Who the shell was opened for, which a sign-in since may have changed.
  const { HOME: _home, USER: _user, ...launched } = withoutSettings(tty.launchEnv);
  const dirs = new Set([dirname(path), CORE_BIN_PATH, BIN_PATH, ...(cmd.env.PATH ?? '').split(':').filter(isSharedDir)]);
  ctx.setEnv({ ...launched, ...env, PATH: [...dirs].join(':'), JSON_OUTPUT: '1' });
  ctx.setCwd('/');
  ctx.setHostData(callers.getHostData());
  ctx.redirectStdin(callers.getStdin());
  ctx.redirectStdout(callers.getStdout());
  ctx.redirectStderr(callers.getStderr());
  return await tty.runAndCapture(`${shq(path)} ${args}`, ctx, { signal: cmd.interruptSignal });
};

/**
 * What the command at `path`, one that `answersForAll`, answers to `args`, for every caller who reads
 * the same, has the same `PATH` and is alike in `passedOnKey`.
 */
export const runForAll = (cmd: Command, path: string, args: string): Promise<{ code: number; stdout: string; stderr: string }> =>
  runShared(cmd, path, args, passedOn(cmd.env));
