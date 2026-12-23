/**
 * supervisor remove — have the supervisor take a service beside EiN out again: the media service
 * (ems), the language model (llm), the devices sidecar (devices) or the address lookup server
 * (nominatim). Its container goes; its image and its data stay on the machine. It runs on after the
 * command returns; `supervisor status` says how far it got. EiN restarts during it.
 */

import { parseArgs } from '../../../../lib/args/mod.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';
import { asker, askSupervisor } from './client.ts';

export const supervisorRemove = async (cmd: Command): CmdReturn => {
  const [name] = parseArgs(cmd.args)._;
  if (!name) {
    await cmd.writeError('supervisor remove: name a service: ems, llm, devices or nominatim\n');
    return 2;
  }
  try {
    await askSupervisor(cmd, 'POST', `/v0/remove/${encodeURIComponent(name)}`, { by: asker(cmd) });
  } catch (error) {
    await cmd.writeError(`supervisor remove: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  if (cmd.json) await cmd.writeJSON({ ok: true });
  else await cmd.write(`The supervisor is removing ${name}, whose data stays; supervisor status says how far it got\n`);
  return 0;
};

supervisorRemove.spec = {
  name: 'supervisor-remove',
  admin: true,
  effect: 'write' as const,
  description: 'Have the supervisor take a service beside EiN out again: its container goes, its image and its data stay on the machine',
  args: [
    {
      name: 'service',
      type: 'string' as const,
      description: 'ems, llm, devices or nominatim',
    },
  ],
  examples: ['supervisor remove llm'],
};
