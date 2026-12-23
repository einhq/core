/**
 * The key exchange of a connection to EiN's SSH server: post-quantum with a client that has
 * it, elliptic curves with an older one, and never MODP Diffie-Hellman.
 */

import { assertEquals, assertRejects } from '@std/assert';
import { Client } from 'ssh2';
import { SystemTestHarness } from '../../../testing/mod.ts';

const harness = new SystemTestHarness({ ssh: true, boot: true });

/** Sign in, offering `kex` or what the client offers by default, and answer with the algorithm chosen. */
async function keyExchange(port: number, kex?: string[]): Promise<string> {
  const client = new Client();
  let chosen = '';
  client.on('handshake', (negotiated) => chosen = negotiated.kex);
  client.on('error', () => {});
  await client.connect({ host: '127.0.0.1', port, username: 'admin', password: 'admin', ...(kex ? { algorithms: { kex } } : {}) });
  client.end();
  return chosen;
}

Deno.test({
  name: 'ssh server: the key exchange is post-quantum where the client has it',
  sanitizeResources: false,
  sanitizeOps: false,
}, async () => {
  const { sshPort } = await harness.start();
  try {
    assertEquals(await keyExchange(sshPort), 'mlkem768x25519-sha256');
    assertEquals(await keyExchange(sshPort, ['curve25519-sha256', 'mlkem768x25519-sha256']), 'curve25519-sha256');
    assertEquals(await keyExchange(sshPort, ['ecdh-sha2-nistp256']), 'ecdh-sha2-nistp256');
    await assertRejects(() => keyExchange(sshPort, ['diffie-hellman-group14-sha256']));
  } finally {
    await harness.stop();
  }
});
