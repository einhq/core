/**
 * Shared subcommand dispatch for the `group: true` commands, core's and a module's (`@ein/client`).
 *
 * A group command is a thin router: `pipeline status` becomes `pipeline-status`.
 * Commands whose spec says `daemon: true`, such as `pipeline-engine`, are
 * refused and named as the service they belong to: run from a caller's session,
 * a second engine would consume the same queue and advance every instance twice.
 */

import { UnknownFlagsError } from '../../lib/args/mod.ts';
import type { CmdReturn, Command as ModuleCommand, ModuleSystemCore } from '../../client/mod.ts';
import type { CmdSpec } from './spec.ts';

/**
 * What dispatch uses of a command. A module's type leaves out `cem`, which the command it is handed has.
 * Not the execution manager's own type, which would bring Node's into the UI's type-check through `@ein/client`.
 */
type GroupCommand = Pick<ModuleCommand, 'args' | 'writeError' | 'executeInline'> & {
  readonly sys: ModuleSystemCore & { readonly cem?: { get(name: string): CmdSpec | undefined } };
};

/**
 * Re-quote an argument for `executeInline`.
 *
 * Escape before quoting: arguments arrive already expanded by the caller's
 * shell, and a bare `"${a}"` would split `--params '{"kind":"a"}'` into nonsense
 * and re-expand any `$` or backtick the value carries.
 */
const quote = (arg: string): string => `"${arg.replace(/(["\\$`])/g, '\\$1')}"`;

/** Run `<group>-<subcommand>` with the rest of the arguments, its output and exit code the group's own. */
export const dispatchSubcommand = async (cmd: GroupCommand, group: string): CmdReturn => {
  const [subcommand, ...args] = cmd.args;

  if (subcommand?.startsWith('-')) throw new UnknownFlagsError([subcommand]);

  try {
    if (!subcommand) {
      throw new Error('missing subcommand');
    }

    const name = `${group}-${subcommand}`;

    if (cmd.sys.cem?.get(name)?.daemon) {
      await cmd.writeError(`${group}: '${subcommand}' is a long-running daemon, not a subcommand\n`);
      await cmd.writeError(`Use 'service start ${name}' to run it\n`);
      return 1;
    }

    return cmd.executeInline(`${name} ${args.map(quote).join(' ')}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await cmd.writeError(`${group}: ${message}\n`);
    return 1;
  }
};
