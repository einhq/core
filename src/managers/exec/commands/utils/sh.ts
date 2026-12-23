import { BashSyntaxError, BROKEN_PIPE_STATUS, BrokenPipeError, SHELL_OPTION_FLAG_MAP } from '@ein/bash-executor';
import type { Command } from '../../command.ts';
import { signalExitCode } from '../../signal.ts';
import type { CmdReturn } from '../../types.ts';

/**
 * `sh` and `bash`: run a script in a shell of its own, from a string (`-c`), a file or stdin.
 *
 * What other programs send over SSH is written this way (`ssh-copy-id`, `ssh host bash -s < script`).
 * The script sees the environment and none of the calling shell's functions, aliases or options,
 * and nothing it sets comes back. `sh` runs it in POSIX mode, as bash does under that name.
 */

class ShellUsageError extends Error {}

type Invocation = {
  /** Run the first operand as the script (`-c`). */
  command: boolean;
  /** Read the script from stdin, the operands being its arguments (`-s`). */
  stdin: boolean;
  /** `set`'s options by name, as `-e`, `+e` and `-o NAME` turn them on and off. */
  options: [name: string, on: boolean][];
  operands: string[];
};

/** Options about how an interactive or a login shell starts, which mean nothing for a script here. */
const IGNORED_LETTERS = new Set(['i', 'l']);
const IGNORED_LONG = new Set(['--login', '--noprofile', '--norc']);
const OPTION_NAMES = new Set([...Object.values(SHELL_OPTION_FLAG_MAP), 'pipefail', 'posix']);

/** The options, up to the first word that is not one. */
const parseInvocation = (args: string[]): Invocation => {
  const invocation: Invocation = { command: false, stdin: false, options: [], operands: [] };
  let i = 0;
  for (; i < args.length; i++) {
    const word = args[i];
    if (word === '--' || word === '-') {
      i++;
      break;
    }
    if (!/^[-+]./.test(word)) break;
    if (word === '--posix') {
      invocation.options.push(['posix', true]);
      continue;
    }
    if (IGNORED_LONG.has(word)) continue;
    if (word.startsWith('--')) throw new ShellUsageError(`${word}: invalid option`);

    const on = word[0] === '-';
    for (const letter of word.slice(1)) {
      if (on && letter === 'c') invocation.command = true;
      else if (on && letter === 's') invocation.stdin = true;
      else if (letter === 'o') {
        const name = args[++i];
        if (name === undefined) throw new ShellUsageError(`${word[0]}o: option requires an argument`);
        if (!OPTION_NAMES.has(name)) throw new ShellUsageError(`${name}: invalid option name`);
        invocation.options.push([name, on]);
      } else if (letter in SHELL_OPTION_FLAG_MAP) invocation.options.push([SHELL_OPTION_FLAG_MAP[letter], on]);
      else if (!IGNORED_LETTERS.has(letter)) throw new ShellUsageError(`${word[0]}${letter}: invalid option`);
    }
  }
  invocation.operands = args.slice(i);
  if (invocation.command && invocation.operands.length === 0) throw new ShellUsageError('-c: option requires an argument');
  return invocation;
};

const runShell = async (cmd: Command, name: 'sh' | 'bash'): CmdReturn => {
  let invocation: Invocation;
  try {
    invocation = parseInvocation(cmd.args);
  } catch (error) {
    if (!(error instanceof ShellUsageError)) throw error;
    await cmd.writeError(
      `${name}: ${error.message}\nusage: ${name} [options] -c script [name [argument ...]] | ${name} [options] file [argument ...] | ${name} [options] -s [argument ...]\n`,
    );
    return 2;
  }

  const { command, stdin, operands } = invocation;
  let script: string;
  let title: string = name;
  let args = operands;
  let file: string | undefined;

  if (command) {
    script = operands[0];
    title = operands[1] ?? name;
    args = operands.slice(2);
  } else if (operands.length > 0 && !stdin) {
    file = title = operands[0];
    args = operands.slice(1);
    try {
      script = await cmd.opts.tty.readFile!(cmd.opts.ctx, file);
    } catch (error) {
      await cmd.writeError(`${name}: ${file}: ${(error as Error).message}\n`);
      return 127;
    }
    if (/^#!ts\r?\n/.test(script)) {
      await cmd.writeError(`${name}: ${file}: not a shell script: run it by its name\n`);
      return 126;
    }
  } else {
    if (cmd.hasTerminal && cmd.opts.stdin === cmd.opts.tty.getIO().stdin) {
      await cmd.writeError(`${name}: this terminal is a shell already: give a script with -c, as a file or on stdin\n`);
      return 2;
    }
    script = await cmd.stdin.text();
  }
  if (cmd.interrupted) return signalExitCode(cmd.signal ?? 'SIGINT');

  const { PID: _, ...env } = cmd.env;
  try {
    return await cmd.opts.tty.runScript(script, cmd.opts.ctx, {
      name: title,
      args,
      env,
      file,
      command,
      options: [...(name === 'sh' ? [['posix', true] as [string, boolean]] : []), ...invocation.options],
      signal: cmd.interruptSignal,
    });
  } catch (error) {
    if (cmd.interrupted) return signalExitCode(cmd.signal ?? 'SIGINT');
    if (error instanceof BrokenPipeError) return BROKEN_PIPE_STATUS;
    if (!(error instanceof BashSyntaxError)) throw error;
    await cmd.writeError(`${title}: ${error.getFormattedMessage()}\n`);
    return 2;
  }
};

const specOf = (name: 'sh' | 'bash', description: string) => ({
  name,
  // It runs whatever it is given, which its own words do not tell.
  effect: 'write' as const,
  json: false,
  description,
  args: [
    { name: 'script', type: 'string' as const, description: 'with -c the script itself, else the file it is in; from stdin if omitted', optional: true },
    { name: 'argument', type: 'string' as const, description: "the script's $1, $2 and on; with -c the first is its $0", optional: true },
  ],
  flags: [
    { name: 'c', type: 'bool' as const, description: 'run the first argument as the script' },
    { name: 's', type: 'bool' as const, description: 'read the script from stdin, every argument being one of its own' },
    { name: 'e', type: 'bool' as const, description: 'end at the first command that fails; the other letters of set work too (-u, -x, -n)' },
    { name: 'o', type: 'string' as const, description: 'turn on an option of set by its name, such as pipefail' },
  ],
  examples: [`${name} -c 'echo "$1"' ${name} hello`, `${name} -e ~/sweep.sh`],
});

export const sh = (cmd: Command): CmdReturn => runShell(cmd, 'sh');
sh.spec = specOf('sh', 'Run a script in a shell of its own, in POSIX mode');

export const bash = (cmd: Command): CmdReturn => runShell(cmd, 'bash');
bash.spec = specOf('bash', 'Run a script in a shell of its own');
