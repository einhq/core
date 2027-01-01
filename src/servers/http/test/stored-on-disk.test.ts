/**
 * A sender is told that its file is stored only once the disk itself has it: the content and its name are
 * synced before the answer, a sync that fails is an error, and what EiN can make again is not synced.
 */

import { assertEquals, assertNotEquals, assertRejects } from '@std/assert';
import { encodeBase64 } from '@std/encoding';
import { dirname } from '@std/path';
import { ADMIN_ACCESS } from '../../../lib/access/mod.ts';
import { DiskFileRegistry, TieredFileRegistry } from '../../../registries/file/mod.ts';
import { SystemTestHarness } from '../../../testing/mod.ts';

const bytes = (length: number, seed = 0): Uint8Array<ArrayBuffer> => Uint8Array.from({ length }, (_, i) => (i * 31 + seed) % 251);

type Synced = { inode: string; size: number };

/** Records what is synced while `work` runs, in order; the syncs that `fails` picks fail as a broken disk's do. */
async function synced<T>(work: () => Promise<T>, fails: (synced: Deno.FileInfo) => boolean = () => false): Promise<{ result: T; syncs: Synced[] }> {
  const { sync, syncData } = Deno.FsFile.prototype;
  const syncs: Synced[] = [];
  const watch = (original: () => Promise<void>) =>
    async function (this: Deno.FsFile) {
      const info = await this.stat();
      const { dev, ino, size } = info;
      if (fails(info)) throw Object.assign(new Error('Input/output error (os error 5)'), { code: 'EIO' });
      await original.call(this);
      syncs.push({ inode: `${dev}:${ino}`, size });
    };
  Deno.FsFile.prototype.sync = watch(sync);
  Deno.FsFile.prototype.syncData = watch(syncData);
  try {
    return { result: await work(), syncs };
  } finally {
    Object.assign(Deno.FsFile.prototype, { sync, syncData });
  }
}

const isFile = (info: Deno.FileInfo): boolean => info.isFile;

const inodeOf = async (path: string): Promise<string> => {
  const { dev, ino } = await Deno.stat(path);
  return `${dev}:${ino}`;
};

Deno.test({ name: 'an upload is on the disk before it is answered as stored', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const root = await Deno.makeTempDir({ prefix: 'ein-stored-' });
  const harness = new SystemTestHarness({ fileRoot: root });
  const { baseUrl, vfs } = await harness.start();
  const { cookie } = await harness.createHttpSession();
  const { client, sftp } = await harness.connectSFTP();
  const tus = { 'Tus-Resumable': '1.0.0', cookie };

  const diskPath = async (path: string): Promise<string> => {
    const { id } = await vfs.get(ADMIN_ACCESS, path);
    return `${root}/${id.slice(-2)}/${id}`;
  };
  /** That `syncs` has the whole file at the VFS `path`, and then its folder and the store's. */
  const assertOnDisk = async (path: string, size: number, syncs: Synced[]) => {
    const file = await diskPath(path);
    const inode = await inodeOf(file);
    const at = syncs.findLastIndex((each) => each.inode === inode && each.size === size);
    assertNotEquals(at, -1, 'the content was not synced');
    const after = syncs.slice(at + 1).map((each) => each.inode);
    assertEquals([after.includes(await inodeOf(dirname(file))), after.includes(await inodeOf(root))], [true, true], 'its name was not synced');
  };
  /** Whether the next start records what the file at the VFS `path` holds. */
  const isNoted = async (path: string): Promise<boolean> => {
    const { id } = await vfs.get(ADMIN_ACCESS, path);
    for await (const { name } of Deno.readDir(`${root}/.ein-replacing`)) {
      if (name.endsWith(`.${id}.open`) || name.endsWith('.done') && (await Deno.readTextFile(`${root}/.ein-replacing/${name}`)).includes(id)) return true;
    }
    return false;
  };
  const send = async (method: string, path: string, body?: BodyInit, headers: Record<string, string> = { cookie }): Promise<Response> => {
    const res = await fetch(`${baseUrl}${path}`, { method, headers, body });
    await res.body?.cancel();
    return res;
  };
  const begin = async (name: string, length: number): Promise<string> => {
    const metadata = `filename ${encodeBase64(name)},dir ${encodeBase64('/tmp')}`;
    return (await send('POST', '/upload/', undefined, { ...tus, 'Upload-Length': String(length), 'Upload-Metadata': metadata })).headers.get('location')!;
  };
  const patch = async (location: string, offset: number, body: BodyInit): Promise<Response> =>
    await send('PATCH', location, body, { ...tus, 'Upload-Offset': String(offset), 'Content-Type': 'application/offset+octet-stream' });

  try {
    await t.step('POST, and PUT of a new file', async () => {
      for (const [method, path] of [['POST', '/file/tmp/?name=new.bin'], ['PUT', '/file/tmp/put.bin']]) {
        const { result, syncs } = await synced(() => send(method, path, bytes(3000)));
        assertEquals(result.status, 201);
        await assertOnDisk(method === 'POST' ? '/tmp/new.bin' : '/tmp/put.bin', 3000, syncs);
      }
    });

    await t.step('PUT over a file with content', async () => {
      const { result, syncs } = await synced(() => send('PUT', '/file/tmp/put.bin', bytes(2000, 5)));
      assertEquals(result.status, 201);
      await assertOnDisk('/tmp/put.bin', 2000, syncs);
    });

    await t.step('the last piece of an upload in pieces, and not those before', async () => {
      const location = await begin('pieces.bin', 5000);
      const first = await synced(() => patch(location, 0, bytes(5000).subarray(0, 2000)));
      assertEquals([first.result.status, first.syncs.length], [204, 0]);
      const last = await synced(() => patch(location, 2000, bytes(5000).subarray(2000)));
      assertEquals(last.result.status, 204);
      await assertOnDisk('/tmp/pieces.bin', 5000, last.syncs);
    });

    await t.step("SFTP's close", async () => {
      const { syncs } = await synced(() => sftp.writeFile('/tmp/sftp.bin', bytes(70_000)));
      await assertOnDisk('/tmp/sftp.bin', 70_000, syncs);
    });

    await t.step('a disk that fails is an error to the sender', async () => {
      const post = await synced(() => send('POST', '/file/tmp/?name=lost.bin', bytes(3000)), isFile);
      assertEquals([post.result.status, await vfs.exists(ADMIN_ACCESS, '/tmp/lost.bin')], [500, false]);

      const location = await begin('lost-pieces.bin', 1000);
      const last = await synced(() => patch(location, 0, bytes(1000)), isFile);
      assertEquals([last.result.status, await vfs.exists(ADMIN_ACCESS, '/tmp/lost-pieces.bin')], [500, false]);

      await synced(() => assertRejects(() => sftp.writeFile('/tmp/lost-sftp.bin', bytes(3000))), isFile);
      assertEquals((await vfs.get(ADMIN_ACCESS, '/tmp/lost-sftp.bin')).attrs.sha256 ?? null, null);
      // The session goes on
      await sftp.writeFile('/tmp/after.bin', bytes(10));
      assertEquals((await sftp.stat('/tmp/after.bin')).size, 10);
    });

    await t.step('a file that was there is not said to have content the disk did not take', async () => {
      await vfs.create(ADMIN_ACCESS, 'file', '/tmp', 'empty.bin');
      assertEquals((await synced(() => send('PUT', '/file/tmp/empty.bin', bytes(3000)), isFile)).result.status, 500);
      assertEquals((await vfs.get(ADMIN_ACCESS, '/tmp/empty.bin')).attrs.sha256 ?? null, null);

      await sftp.writeFile('/tmp/there.bin', bytes(100));
      await synced(() => assertRejects(() => sftp.writeFile('/tmp/there.bin', bytes(3000))), isFile);
      assertEquals((await vfs.get(ADMIN_ACCESS, '/tmp/there.bin')).attrs.sha256 ?? null, null);
      assertEquals(await isNoted('/tmp/there.bin'), true);
    });

    await t.step('nor is one that another is writing too', async () => {
      await sftp.writeFile('/tmp/shared.bin', bytes(100));
      const other = await vfs.open(ADMIN_ACCESS, '/tmp/shared.bin', { mode: 'a' });
      await synced(() => assertRejects(() => sftp.writeFile('/tmp/shared.bin', bytes(3000))), isFile);
      assertEquals((await vfs.get(ADMIN_ACCESS, '/tmp/shared.bin')).attrs.sha256 ?? null, null);
      await other.close();
    });

    await t.step('new content whose name cannot be synced is an error, and the node says what the file holds', async () => {
      await send('PUT', '/file/tmp/named.bin', bytes(3000));
      const bucket = await inodeOf(dirname(await diskPath('/tmp/named.bin')));
      const put = await synced(() => send('PUT', '/file/tmp/named.bin', bytes(2000, 5)), ({ dev, ino }) => `${dev}:${ino}` === bucket);
      assertEquals(put.result.status, 500);
      assertEquals((await vfs.get(ADMIN_ACCESS, '/tmp/named.bin')).attrs.size, 2000);
      assertEquals((await Deno.stat(await diskPath('/tmp/named.bin'))).size, 2000);
      assertEquals(await isNoted('/tmp/named.bin'), true);
    });

    await t.step('a file deleted while it is open closes as before', async () => {
      const handle = await sftp.open('/tmp/gone.bin', 'w');
      await sftp.write(handle, bytes(100), 0, 100, 0);
      await vfs.unlink(ADMIN_ACCESS, '/tmp/gone.bin', '/tmp');
      await sftp.close(handle);
    });

    await t.step('an upload whose pieces a power cut shortened begins again', async () => {
      const location = await begin('cut.bin', 5000);
      assertEquals((await patch(location, 0, bytes(3000))).status, 204);
      await Deno.truncate(await diskPath(`/var/spool/uploads/${ADMIN_ACCESS.uid}/${location.split('/').at(-1)}`), 1000);
      assertEquals((await patch(location, 3000, bytes(2000))).status, 404);
      assertEquals((await send('HEAD', location, undefined, tus)).status, 404);
      assertEquals(await vfs.exists(ADMIN_ACCESS, '/tmp/cut.bin'), false);
    });

    await t.step('an upload goes on from what a crash kept from its node', async () => {
      const location = await begin('crash.bin', 5000);
      assertEquals((await patch(location, 0, bytes(5000).subarray(0, 2000))).status, 204);
      await Deno.writeFile(await diskPath(`/var/spool/uploads/${ADMIN_ACCESS.uid}/${location.split('/').at(-1)}`), bytes(5000).subarray(2000, 3000), { append: true });
      const head = await send('HEAD', location, undefined, tus);
      assertEquals([head.status, head.headers.get('upload-offset')], [200, '3000']);
      assertEquals((await patch(location, 3000, bytes(5000).subarray(3000))).status, 204);
      assertEquals(await Deno.readFile(await diskPath('/tmp/crash.bin')), bytes(5000));
    });
  } finally {
    client.end();
    await harness.stop();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('content that may be lost is not synced', async () => {
  const root = await Deno.makeTempDir({ prefix: 'ein-stored-' });
  const registry = new TieredFileRegistry({
    safe: new DiskFileRegistry({ rootPath: `${root}/safe` }),
    volatile: new DiskFileRegistry({ rootPath: `${root}/volatile`, mayBeLost: true }),
  });
  await registry.init();
  try {
    for (const [tier, count] of [['safe', 3], ['volatile', 0]] as const) {
      const { syncs } = await synced(async () => {
        const handle = await registry.open('01JFX7Q2M8K4T6V9B3N5R0WD1C', { tier } as Record<string, unknown>, 'w');
        await handle.write(bytes(100));
        await handle.sync();
        await handle.close();
      });
      assertEquals([tier, syncs.length], [tier, count]);
    }
  } finally {
    await registry.dispose();
    await Deno.remove(root, { recursive: true });
  }
});
