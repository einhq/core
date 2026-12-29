/** `ssh-keyscan`: the host key another machine shows, to compare and to pin. */

import type { SshHostKey } from '../../../../lib/api/ssh.ts';
import { parseArgs } from '../../../../lib/args/mod.ts';
import { scanHostKey, sshAllowed } from '../../../../lib/ssh/mod.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';

export const sshKeyscan = async (cmd: Command): CmdReturn => {
  const flags = parseArgs(cmd.args, { string: ['p', 'T'], boolean: ['l'] });
  const host = flags._[0] as string | undefined;
  if (!host) {
    await cmd.writeError('ssh-keyscan: missing host\n');
    return 1;
  }
  if (!await sshAllowed(cmd.sys.vfs, cmd.access)) {
    await cmd.writeError('ssh-keyscan: permission denied, only members of the group ssh may connect to other machines\n');
    return 1;
  }
  const port = Number(flags.p ?? 22);
  const timeout = Number(flags.T ?? 15);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    await cmd.writeError(`ssh-keyscan: bad port '${flags.p}'\n`);
    return 1;
  }
  if (!(timeout > 0)) {
    await cmd.writeError(`ssh-keyscan: bad timeout '${flags.T}'\n`);
    return 1;
  }

  try {
    const { legacy, ...key } = await scanHostKey({ host, port, connectTimeout: timeout * 1000 });
    if (cmd.json) {
      await cmd.writeJSON({ host, port, ...key, ...(legacy ? { legacy } : {}) } satisfies SshHostKey);
      return 0;
    }
    if (legacy) await cmd.writeError(`ssh-keyscan: ${host} has only SHA-1 algorithms, which an sftp mount offers with the option legacy\n`);
    await cmd.write(flags.l ? `${key.fingerprint} ${host} (${key.type})\n` : `${key.line}\n`);
    return 0;
  } catch (error) {
    await cmd.writeError(`ssh-keyscan: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
};

sshKeyscan.spec = {
  name: 'ssh-keyscan',
  effect: 'read' as const,
  description: "Show another machine's host key, as a line for known_hosts or as its fingerprint (members of group ssh)",
  args: [
    { name: 'host', type: 'string' as const, description: 'the machine' },
  ],
  flags: [
    { name: 'p', type: 'number' as const, description: 'port (default 22)' },
    { name: 'T', type: 'number' as const, description: 'seconds to wait for it (default 15)' },
    { name: 'l', type: 'bool' as const, description: 'the fingerprint, as hostkey= of an sftp mount takes it' },
  ],
  examples: ['ssh-keyscan nas.local', 'ssh-keyscan -l -p 2222 backup.example.com'],
  returns: 'a known_hosts line; JSON mode: { host, port, type, fingerprint, line, legacy? }, legacy when the server has only SHA-1 algorithms.',
};
