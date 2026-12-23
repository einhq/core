/**
 * supervisor install — have the supervisor install a service beside EiN: the media service (ems),
 * the language model (llm), the devices sidecar (devices) or the address lookup server (nominatim),
 * which takes the region whose map it holds. It runs on after the command returns; `supervisor status` says how far it got. EiN restarts during it.
 */

import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';
import { asker, askSupervisor } from './client.ts';

export const supervisorInstall = async (cmd: Command): CmdReturn => {
  const [name, region] = cmd.args.filter((arg) => !arg.startsWith('-'));
  if (!name) {
    await cmd.writeError('supervisor install: name a service: ems, llm, devices, or nominatim with a region such as europe/sweden\n');
    return 2;
  }
  try {
    await askSupervisor(cmd, 'POST', `/v0/install/${encodeURIComponent(name)}`, { by: asker(cmd), ...(region ? { region } : {}) });
  } catch (error) {
    await cmd.writeError(`supervisor install: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  if (cmd.json) await cmd.writeJSON({ ok: true });
  else await cmd.write(`The supervisor is installing ${name}${region ? ` with the map of ${region}` : ''}; supervisor status says how far it got\n`);
  return 0;
};

supervisorInstall.spec = {
  name: 'supervisor-install',
  admin: true,
  effect: 'write' as const,
  description: 'Have the supervisor install a service beside EiN: the media service, the language model, the devices sidecar or the address lookup server',
  args: [
    {
      name: 'service',
      type: 'string' as const,
      description: 'ems, llm, devices or nominatim',
    },
    {
      name: 'region',
      type: 'string' as const,
      optional: true,
      description: 'The region whose map nominatim holds, by its path on https://download.geofabrik.de, such as europe/sweden; the others take none',
    },
  ],
  examples: ['supervisor install ems', 'supervisor install nominatim europe/sweden'],
};
