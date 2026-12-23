import { dispatchSubcommand } from '../../../dispatch.ts';
import type { Command } from '../../../command.ts';
import type { CmdReturn } from '../../../types.ts';

/** `access info` and `access set` for who has access to a node, `access log` for who used it. */
export const access = (cmd: Command): CmdReturn => dispatchSubcommand(cmd, 'access');

access.spec = {
  name: 'access',
  json: false,
  description: 'Show and set who has access to a node, and read the access log',
  args: [
    {
      name: 'subcommand',
      type: 'subcommand' as const,
      description: 'Subcommand to run',
    },
  ],
  group: true,
};
