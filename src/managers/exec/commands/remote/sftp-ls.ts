/** `sftp-ls`: what a folder of another machine holds, over SFTP, which an account without a shell has too. */

import * as posix from '@std/path/posix';
import type { Client } from 'ssh2';
import type { SftpEntry, SftpListing } from '../../../../lib/api/ssh.ts';
import { parseArgs } from '../../../../lib/args/mod.ts';
import { connectSsh, parseScpOperand, parseSshTarget, sftpKind } from '../../../../lib/ssh/mod.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';
import { applySshOption, checkSshAllowed, connectOptions, hostSettings, parsePort, type SshConfigOptions, sshUserFromCommand } from './options.ts';

const byName = new Intl.Collator('en', { numeric: true });

export const sftpLs = async (cmd: Command): CmdReturn => {
  const flags = parseArgs(cmd.args, { string: ['P', 'i', 'F', 'o', 'hostkey'], boolean: ['B', 'legacy', 'dirs'], collect: ['o'] });
  const spec = flags._[0] as string | undefined;
  if (!spec || flags._.length > 1) {
    await cmd.writeError('usage: sftp-ls [--dirs] [-B] [-P port] [-i identity] [-F configfile] [-o option] [--hostkey SHA256:…] [--legacy] [user@]host[:path]\n');
    return 1;
  }
  if (!await checkSshAllowed(cmd, 'sftp-ls')) return 1;

  const abort = new AbortController();
  cmd.onInterrupt(() => abort.abort());
  let client: Client | undefined;
  try {
    const { host, user, path } = parseScpOperand(spec) ?? { ...parseSshTarget(spec), path: '' };
    const config: SshConfigOptions = {};
    for (const option of flags.o as string[]) applySshOption(config, option);
    if (flags.P) config.port = parsePort(flags.P);
    if (flags.i) config.identity = flags.i;
    if (flags.B) config.batchMode = true;
    if (user) config.user = user;

    client = await connectSsh(sshUserFromCommand(cmd), {
      ...connectOptions(host, await hostSettings(cmd, host, config, flags.F), abort.signal),
      hostKeyFingerprint: flags.hostkey,
      legacyAlgorithms: flags.legacy,
    });
    abort.signal.addEventListener('abort', () => client?.end(), { once: true });
    const sftp = await client.sftp();
    const root = await sftp.realpath(path || '.');

    const entries: SftpEntry[] = [];
    await Promise.all((await sftp.readdir(root)).map(async ({ filename: name, attrs }) => {
      if (name === '.' || name === '..') return;
      const found = sftpKind(attrs) === 'link' ? await sftp.stat(posix.join(root, name)).catch(() => attrs) : attrs;
      const type = sftpKind(found);
      if (flags.dirs && type !== 'directory') return;
      entries.push({ name, type, ...(type === 'file' && found.size !== undefined ? { size: Number(found.size) } : {}) });
    }));
    entries.sort((a, b) => byName.compare(a.name, b.name));

    if (cmd.json) await cmd.writeJSON({ path: root, entries } satisfies SftpListing);
    else await cmd.write(entries.map(({ name, type }) => `${name}${type === 'directory' ? '/' : ''}\n`).join(''));
    return 0;
  } catch (error) {
    if (abort.signal.aborted) return 130;
    await cmd.writeError(`sftp-ls: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    cmd.onInterrupt(null);
    client?.end();
  }
};

sftpLs.spec = {
  name: 'sftp-ls',
  effect: 'write' as const,
  description: 'List a folder of another machine over SFTP (members of group ssh)',
  args: [
    { name: 'folder', type: 'string' as const, description: "[user@]host[:path]; without a path, the remote user's home" },
  ],
  flags: [
    { name: 'dirs', type: 'bool' as const, description: 'folders only, and links to folders' },
    { name: 'B', type: 'bool' as const, description: 'batch mode: never ask for passwords or passphrases' },
    { name: 'P', type: 'number' as const, description: 'port (default 22)' },
    { name: 'i', type: 'path' as const, description: 'identity file' },
    { name: 'F', type: 'path' as const, description: 'config file (default ~/.ssh/config; none: no file)' },
    { name: 'o', type: 'string' as const, repeatable: true, description: 'ssh option, e.g. StrictHostKeyChecking=accept-new' },
    { name: 'hostkey', type: 'string' as const, description: 'accept exactly this host key (SHA256:…), whatever known_hosts says' },
    { name: 'legacy', type: 'bool' as const, description: 'also offer SHA-1 algorithms, for a server too old for others' },
  ],
  examples: ['sftp-ls anna@nas.local', 'sftp-ls --dirs anna@nas.local:/srv'],
  returns: 'a name a line, a folder with / after it; JSON mode: { path, entries: [{ name, type, size? }] }, path being the absolute one.',
};
