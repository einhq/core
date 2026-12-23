/**
 * EiN's SSH server compresses a connection for a client that asks for it, as `ssh -C` does,
 * and starts once the client has signed in.
 */

import { assertEquals } from '@std/assert';
import { Client } from 'ssh2';
import { SystemTestHarness } from '../../../testing/mod.ts';

const harness = new SystemTestHarness({ ssh: true, boot: true });

Deno.test({
  name: 'ssh server: a compressed connection runs a command and copies a file over SFTP',
  sanitizeResources: false,
  sanitizeOps: false,
}, async () => {
  const { sshPort } = await harness.start();
  const client = new Client();
  try {
    let agreed: string[] = [];
    client.on('handshake', ({ cs, sc }) => agreed = [cs.compress, sc.compress]);
    await client.connect({
      host: '127.0.0.1',
      port: sshPort,
      username: 'admin',
      password: 'admin',
      algorithms: { compress: ['zlib@openssh.com', 'none'] },
    });
    assertEquals(agreed, ['zlib@openssh.com', 'zlib@openssh.com']);

    const channel = await client.exec('seq 1 100000');
    const numbers = await new Response(channel.stdout).text();
    assertEquals([numbers.length, numbers.slice(-13)], [588_895, '99999\n100000\n']);

    const sftp = await client.sftp();
    const file = crypto.getRandomValues(new Uint8Array(65536));
    await sftp.writeFile('/home/admin/noise.bin', file);
    assertEquals(new Uint8Array(await sftp.readFile('/home/admin/noise.bin')), file);
  } finally {
    client.end();
    await harness.stop();
  }
});
