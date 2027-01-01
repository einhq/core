import { assertEquals } from '@std/assert';
import { NodeAlreadyExistsError, NodeNotFoundError } from '../../../vfs/mod.ts';
import { handlePutFile } from '../handlers/put-file.ts';
import type { HttpServerConfig } from '../types.ts';

/**
 * A PUT that finds its path free and then loses the create to another request writes into the
 * file that request made, rather than failing. The facade plays the other request: the path is
 * missing until this one tries to create it, and taken by then. It has no `/etc/frozen-uploads`.
 */
Deno.test('PUT that loses the create race writes into the winner', async () => {
  const written: Uint8Array[] = [];
  let created = false;
  const config = {
    env: { COOKIE_NAME: 'session' },
    vfs: {
      exists: (_access: unknown, path: string) => Promise.resolve(created && path === '/tmp/race.txt'),
      create: () => {
        created = true;
        return Promise.reject(new NodeAlreadyExistsError('parent-id', 'race.txt'));
      },
      get: () => Promise.resolve({ type: 'file' }),
      open: (_access: unknown, path: string) =>
        created
          ? Promise.resolve({
            writable: new WritableStream<Uint8Array>({ write: (chunk) => void written.push(chunk) }),
            size: () => Promise.resolve(0),
            sync: () => Promise.resolve(),
            close: () => Promise.resolve(),
          })
          : Promise.reject(new NodeNotFoundError(path)),
      // The write recorded the size on the node
      update: (_access: unknown, _path: string, opts: { attrs: Record<string, unknown> }) =>
        Promise.resolve({ attrs: { size: written.reduce((size, chunk) => size + chunk.length, 0), ...opts.attrs } }),
    },
  } as unknown as HttpServerConfig;

  const req = new Request('http://localhost/file/tmp/race.txt', { method: 'PUT', body: 'late' });
  const res = await handlePutFile(config, req, new URL(req.url));

  assertEquals(res.status, 201);
  assertEquals((await res.json()).size, 4);
  assertEquals(new TextDecoder().decode(written[0]), 'late');
});
