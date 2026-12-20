import type { HiddenShown, SessionHandover } from '../../../../lib/api/users.ts';
import { parseArgs } from '../../../../lib/args/mod.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';
import { passwordReader } from './password-stdin.ts';

/**
 * Show hidden nodes (`MODE_HIDDEN`, EIN-2119) in this shell's sign-in, or with `--session` the whole
 * sign-in's, after the account's password (`hidden on`); hide them again with no password
 * (`hidden off`). Without `on` or `off`, say whether they are shown.
 */
export const hidden = async (cmd: Command): CmdReturn => {
  const flags = parseArgs(cmd.args, {
    boolean: ['session'],
    string: ['password'],
  });
  const verb = flags._[0] as string | undefined;

  if (verb === undefined) {
    const on = cmd.access.seesHidden === true;
    if (cmd.json) await cmd.writeJSON({ on } satisfies HiddenShown);
    else await cmd.write(on ? 'on\n' : 'off\n');
    return 0;
  }
  if (verb !== 'on' && verb !== 'off') {
    await cmd.writeError(`hidden: say on or off, not '${verb}'\n`);
    return 2;
  }

  let handover: string | undefined;
  try {
    if (verb === 'off') {
      handover = await cmd.hiddenOff(flags.session);
    } else {
      const password = await passwordReader(cmd)(flags.password);
      handover = await cmd.hiddenOn(password ?? await cmd.prompt('Password: ', 'secret', 'add --password=- and give it on stdin'), flags.session);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await cmd.writeError(`hidden: ${message}\n`);
    return 1;
  }

  if (cmd.json) {
    await cmd.writeJSON({ on: verb === 'on', ...(handover ? { handover } : {}) } satisfies HiddenShown & SessionHandover);
  } else {
    const what = flags.session ? 'this sign-in' : 'this shell';
    const off = `hidden off${flags.session ? ' --session' : ''}`;
    await cmd.write(verb === 'off' ? `hidden things are hidden in ${what}\n` : `hidden things show in ${what} until you sign out or run ${off}\n`);
  }

  return 0;
};

hidden.spec = {
  name: 'hidden',
  effect: 'read' as const,
  description:
    'Show hidden things in this shell, or with --session the whole sign-in, after entering your password again; or hide them again. Without on or off, say whether they show',
  args: [
    {
      name: 'state',
      type: 'string' as const,
      description: 'on or off',
      optional: true,
      writes: ['on', 'off'],
    },
  ],
  flags: [
    {
      name: 'password',
      type: 'string' as const,
      description: 'your own password, or - to read it from stdin; prompts if not given',
    },
    {
      name: 'session',
      type: 'bool' as const,
      description: "the session's sign-in, every page and terminal of it, not just this shell's",
    },
  ],
  examples: [
    'hidden',
    'hidden on --session',
    'hidden off --session',
  ],
};
