/**
 * What has not arrived whole collects on the fast disk, and only the finished file is written to the
 * safe tier: unless the fast disk would be left with less than its reserve, counting what is under way.
 */

import { assert, assertEquals, assertRejects } from '@std/assert';
import { encodeBase64 } from '@std/encoding';
import { ADMIN_ACCESS } from '../../../lib/access/mod.ts';
import { sampleDisk } from '../../../lib/metrics/disk.ts';
import type { FileTier } from '../../../registries/file/tier.ts';
import { SystemTestHarness } from '../../../testing/mod.ts';
import { DiskFileRegistry } from '../../../registries/file/mod.ts';
import { handleUploads } from '../nextcloud/uploads.ts';
import type { HttpServerConfig } from '../types.ts';
import { holdBody, spoolContent } from '../upload/spool-dir.ts';
import { bytesToCome } from '../upload/spool-tier.ts';

const GB = 1024 ** 3;
const HOUR = 3600_000;
const SPOOL = `/var/spool/uploads/${ADMIN_ACCESS.uid}`;

const bytes = (length: number, seed = 0): Uint8Array<ArrayBuffer> => Uint8Array.from({ length }, (_, i) => (i * 31 + seed) % 251);

/** The files under `root` this process has open. */
const openUnder = async (root: string): Promise<string[]> => {
  const open: string[] = [];
  for await (const { name } of Deno.readDir('/proc/self/fd')) {
    const path = await Deno.readLink(`/proc/self/fd/${name}`).catch(() => '');
    if (path.startsWith(root)) open.push(path);
  }
  return open;
};

const isThere = (path: string): Promise<boolean> => Deno.stat(path).then(() => true, () => false);

Deno.test({ name: 'where an unfinished upload collects', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const roots = { safe: await Deno.makeTempDir({ prefix: 'ein-safe-' }), volatile: await Deno.makeTempDir({ prefix: 'ein-volatile-' }) };
  const env = { EIN_FILE_ROOT_PATH: roots.safe, EIN_VOLATILE_FILE_ROOT_PATH: roots.volatile };
  const harness = new SystemTestHarness({ ssh: false, fileRoot: roots.safe, volatileRoot: roots.volatile, env });
  const { baseUrl, vfs } = await harness.start();
  const { cookie } = await harness.createHttpSession();
  const config = { vfs, env } as unknown as HttpServerConfig;
  const tus = { 'Tus-Resumable': '1.0.0', cookie };

  const write = async (path: string, content: string | Uint8Array<ArrayBuffer>) => {
    const slash = path.lastIndexOf('/');
    await vfs.ensure(ADMIN_ACCESS, 'file', path.slice(0, slash), path.slice(slash + 1));
    await vfs.replace(ADMIN_ACCESS, path, typeof content === 'string' ? new TextEncoder().encode(content) : content);
  };
  const reserve = (gb: number) => write('/etc/config', `export CFG_UPLOAD_RESERVE_GB='${gb.toFixed(9)}'\n`);
  /** The tiers that have bytes of the file at `path`, and the one its node names. */
  const tiersOf = async (path: string): Promise<(string | undefined)[]> => {
    const { id, props } = await vfs.get(ADMIN_ACCESS, path);
    const on: (string | undefined)[] = [props.tier];
    for (const tier of ['safe', 'volatile'] as const) if (await isThere(`${roots[tier]}/${id.slice(-2)}/${id}`)) on.push(tier);
    return on;
  };
  const diskPath = async (tier: 'safe' | 'volatile', path: string): Promise<string> => {
    const { id } = await vfs.get(ADMIN_ACCESS, path);
    return `${roots[tier]}/${id.slice(-2)}/${id}`;
  };
  const read = async (path: string): Promise<Uint8Array> => {
    const handle = await vfs.open(ADMIN_ACCESS, path, { mode: 'r' });
    try {
      return new Uint8Array(await new Response(handle.readable).arrayBuffer());
    } finally {
      await handle.close();
    }
  };

  const send = async (method: string, path: string, headers: Record<string, string>, body?: BodyInit): Promise<Response> => {
    const res = await fetch(`${baseUrl}${path}`, { method, headers: { ...tus, ...headers }, body });
    await res.body?.cancel();
    return res;
  };
  const begin = async (name: string, length: number): Promise<string> => {
    const metadata = `filename ${encodeBase64(name)},dir ${encodeBase64('/tmp')}`;
    const res = await send('POST', '/upload/', { 'Upload-Length': String(length), 'Upload-Metadata': metadata });
    assertEquals(res.status, 201);
    return res.headers.get('location')!;
  };
  const patch = async (location: string, offset: number, body: BodyInit): Promise<Response> =>
    await send('PATCH', location, { 'Upload-Offset': String(offset), 'Content-Type': 'application/offset+octet-stream' }, body);
  const spoolFile = (location: string): string => `${SPOOL}/${location.split('/').at(-1)}`;

  /** A request of Nextcloud's app, signed in as the administrator. */
  const app = async (method: string, rest: string, headers: Record<string, string> = {}, body?: Uint8Array<ArrayBuffer>): Promise<number> => {
    const prefix = '/remote.php/dav/uploads/admin';
    const url = new URL(`http://ein.example${prefix}${rest}`);
    const length: Record<string, string> = body ? { 'content-length': String(body.length) } : {};
    const user = { access: ADMIN_ACCESS, username: 'admin' } as unknown as Parameters<typeof handleUploads>[3];
    const files = { prefix: '/remote.php/dav/files/admin', root: '/tmp', placed: [] };
    const res = await handleUploads(config, new Request(url, { method, headers: { ...length, ...headers }, body }), url, user, prefix, rest, files);
    await res.body?.cancel();
    return res.status;
  };
  const piecesAt = (id: string): string => `${SPOOL}/pieces-account-${id}`;

  try {
    await t.step('on the fast disk where that has room, and the finished file on the safe tier alone', async () => {
      await reserve(0.000001);
      const location = await begin('film.bin', 5000);
      assertEquals((await patch(location, 0, bytes(5000).subarray(0, 2000))).status, 204);
      assertEquals(await tiersOf(spoolFile(location)), ['volatile', 'volatile']);
      assertEquals((await patch(location, 2000, bytes(5000).subarray(2000))).status, 204);
      assertEquals((await tiersOf('/tmp/film.bin')).slice(1), ['safe']);
      assertEquals(await read('/tmp/film.bin'), bytes(5000));
    });

    await t.step('on the safe tier where the reserve would not be left', async () => {
      await reserve(1e9);
      const location = await begin('tight.bin', 5000);
      assertEquals((await patch(location, 0, bytes(5000).subarray(0, 2000))).status, 204);
      assertEquals(await tiersOf(spoolFile(location)), ['safe', 'safe']);

      // It stays there when there is room again
      await reserve(0.000001);
      assertEquals((await patch(location, 2000, bytes(5000).subarray(2000))).status, 204);
      assertEquals(await read('/tmp/tight.bin'), bytes(5000));
    });

    await t.step('what is under way counts as if it had arrived', async () => {
      const [{ freeBytes }] = await sampleDisk([{ tier: 'volatile', path: roots.volatile }]);
      const length = Math.floor(Math.min(8 * GB, freeBytes / 4));
      await reserve((freeBytes - 1.5 * length) / GB);
      const before = await bytesToCome(vfs, HOUR);
      const first = await begin('first.bin', length);
      assertEquals((await patch(first, 0, bytes(3000))).status, 204);
      assertEquals(await bytesToCome(vfs, HOUR), before + length - 3000);
      const second = await begin('second.bin', length);
      assertEquals([(await tiersOf(spoolFile(first)))[0], (await tiersOf(spoolFile(second)))[0]], ['volatile', 'safe']);
      assertEquals(await bytesToCome(vfs, HOUR), before + length - 3000);

      await send('DELETE', first, {});
      const third = await begin('third.bin', length);
      assertEquals((await tiersOf(spoolFile(third)))[0], 'volatile');
      for (const each of [second, third]) await send('DELETE', each, {});
      assertEquals(await bytesToCome(vfs, HOUR), before);

      // Two at once do not both get the room one has.
      const both = await Promise.all([begin('a.bin', length), begin('b.bin', length)]);
      assertEquals((await Promise.all(both.map(async (each) => (await tiersOf(spoolFile(each)))[0]))).sort(), ['safe', 'volatile']);
      for (const each of both) await send('DELETE', each, {});
      await reserve(0.000001);
    });

    await t.step('one that expired waits for nothing', async () => {
      const location = await begin('old.bin', 5000);
      assertEquals([await bytesToCome(vfs, HOUR), await bytesToCome(vfs, -1000)], [5000, 0]);
      await send('DELETE', location, {});
    });

    await t.step('pieces the fast disk lost, or has only some of, begin the upload again', async () => {
      for (const lose of [(path: string) => Deno.remove(path), (path: string) => Deno.truncate(path, 1000)]) {
        const location = await begin('lost.bin', 5000);
        assertEquals((await patch(location, 0, bytes(3000))).status, 204);
        await lose(await diskPath('volatile', spoolFile(location)));
        assertEquals((await patch(location, 3000, bytes(2000))).status, 404);
        assertEquals(await vfs.exists(ADMIN_ACCESS, '/tmp/lost.bin'), false);
      }
    });

    await t.step('a spool file that is short when it is read is an error', async () => {
      await write('/tmp/short.bin', bytes(100));
      const content = (...sizes: number[]) => new Response(spoolContent(vfs, sizes.map((size) => ({ path: '/tmp/short.bin', size }))).stream).arrayBuffer();
      assertEquals((await content(100, 50)).byteLength, 150);
      await assertRejects(() => content(101), Error, '1 bytes short');
      await assertRejects(() => content(101, 100), Error, '1 bytes short');
    });

    await t.step('a body that replaces a file, when its length is known', async () => {
      const held = async (length: number | undefined): Promise<FileTier | undefined> => {
        const body = await holdBody(config, ADMIN_ACCESS.uid, new Blob([bytes(100)]).stream(), length);
        const { props } = await vfs.get(ADMIN_ACCESS, body.path);
        assertEquals(body.size, 100);
        await body.drop();
        return props.tier;
      };
      assertEquals([await held(100), await held(undefined)], ['volatile', 'safe']);

      assertEquals((await send('PUT', '/file/tmp/film.bin', {}, bytes(700, 5))).status, 201);
      assertEquals(await read('/tmp/film.bin'), bytes(700, 5));
      assertEquals((await tiersOf('/tmp/film.bin')).slice(1), ['safe']);
    });

    await t.step("the pieces of Nextcloud's apps, all on the tier chosen for the whole file", async () => {
      const total = { 'oc-total-length': '3000' };
      assertEquals(await app('MKCOL', '/one'), 201);
      assertEquals(await app('PUT', '/one/1', total, bytes(3000).subarray(0, 1000)), 201);
      assertEquals(await bytesToCome(vfs, HOUR), 2000);
      await reserve(1e9);
      assertEquals(await app('PUT', '/one/2', total, bytes(3000).subarray(1000, 2000)), 201);
      assertEquals(await app('PUT', '/one/2', total, bytes(3000).subarray(1000, 2000)), 204);
      for (const number of [1, 2]) assertEquals(await tiersOf(`${piecesAt('one')}/${number}`), ['volatile', 'volatile']);

      assertEquals(await app('MKCOL', '/two'), 201);
      assertEquals(await app('PUT', '/two/1', total, bytes(1000)), 201);
      await reserve(0.000001);
      assertEquals(await app('PUT', '/two/2', total, bytes(1000)), 201);
      for (const number of [1, 2]) assertEquals(await tiersOf(`${piecesAt('two')}/${number}`), ['safe', 'safe']);
      assertEquals(await app('DELETE', '/two'), 204);

      assertEquals(await app('PUT', '/one/3', total, bytes(3000).subarray(2000)), 201);
      assertEquals(await app('MOVE', '/one/.file', { destination: 'http://ein.example/remote.php/dav/files/admin/phone.bin' }), 201);
      assertEquals(await read('/tmp/phone.bin'), bytes(3000));
      assertEquals((await tiersOf('/tmp/phone.bin')).slice(1), ['safe']);
      assertEquals(await bytesToCome(vfs, HOUR), 0);
    });

    await t.step('a piece past the length the app said, or without one, on the safe tier', async () => {
      assertEquals(await app('MKCOL', '/three'), 201);
      assertEquals(await app('PUT', '/three/1', {}, bytes(10)), 201);
      assertEquals(await app('PUT', '/three/2', { 'oc-total-length': '20' }, bytes(1000)), 201);
      assertEquals(await app('PUT', '/three/2', { 'oc-total-length': '5' }, bytes(1000)), 204);
      for (const number of [1, 2]) assertEquals(await tiersOf(`${piecesAt('three')}/${number}`), ['safe', 'safe']);
      assertEquals(await app('DELETE', '/three'), 204);

      // One that grew past it leaves the fast disk.
      assertEquals(await app('MKCOL', '/four'), 201);
      assertEquals(await app('PUT', '/four/1', { 'oc-total-length': '20' }, bytes(10)), 201);
      assertEquals(await tiersOf(`${piecesAt('four')}/1`), ['volatile', 'volatile']);
      assertEquals(await app('PUT', '/four/1', { 'oc-total-length': '20' }, bytes(1000)), 204);
      assertEquals(await tiersOf(`${piecesAt('four')}/1`), ['safe', 'safe']);
      assertEquals(await app('DELETE', '/four'), 204);
    });

    await t.step('a piece a stop cut off before its first byte is not left out of the file', async () => {
      assertEquals(await app('MKCOL', '/five'), 201);
      assertEquals(await app('PUT', '/five/1', {}, bytes(10)), 201);
      await vfs.create(ADMIN_ACCESS, 'file', piecesAt('five'), '2', { props: { mode: 0o600 } });
      assertEquals(await app('MOVE', '/five/.file', { destination: 'http://ein.example/remote.php/dav/files/admin/hole.bin' }), 409);
      assertEquals(await vfs.exists(ADMIN_ACCESS, '/tmp/hole.bin'), false);
    });

    await t.step('a lone piece cut off is not an empty file', async () => {
      assertEquals(await app('MKCOL', '/lone'), 201);
      await vfs.create(ADMIN_ACCESS, 'file', piecesAt('lone'), '1', { attrs: { uploadLength: 2000 } });
      assertEquals(await app('MOVE', '/lone/.file', { destination: 'http://ein.example/remote.php/dav/files/admin/lone.bin' }), 409);
      assertEquals(await vfs.exists(ADMIN_ACCESS, '/tmp/lone.bin'), false);
    });

    await t.step('with a length that adds up, an empty piece is one', async () => {
      const total = { 'oc-total-length': '10' };
      assertEquals(await app('MKCOL', '/last'), 201);
      assertEquals([await app('PUT', '/last/1', total, bytes(10)), await app('PUT', '/last/2', total, bytes(0))], [201, 201]);
      assertEquals(await app('MOVE', '/last/.file', { destination: 'http://ein.example/remote.php/dav/files/admin/last.bin' }), 201);
      assertEquals(await read('/tmp/last.bin'), bytes(10));
    });

    await t.step('pieces sent at once, or under one number written two ways, get the room of one file', async () => {
      const total = { 'oc-total-length': '1000' };
      assertEquals(await app('MKCOL', '/many'), 201);
      const names = ['1', '01', '001', '2', '3', '4'];
      assertEquals(await Promise.all(names.map((name) => app('PUT', `/many/${name}`, total, bytes(900)))), names.map(() => 201));
      const tiers = await Promise.all(names.map(async (name) => (await tiersOf(`${piecesAt('many')}/${name}`))[0]));
      assertEquals(tiers.filter((tier) => tier === 'volatile').length, 1);
      assertEquals(await app('DELETE', '/many'), 204);

      // The first two at once are on one tier when both are within the length.
      assertEquals(await app('MKCOL', '/pair'), 201);
      await Promise.all(['1', '2'].map((name) => app('PUT', `/pair/${name}`, total, bytes(500))));
      for (const name of ['1', '2']) assertEquals((await tiersOf(`${piecesAt('pair')}/${name}`))[0], 'volatile');
      assertEquals(await app('DELETE', '/pair'), 204);
    });

    await t.step('an upload given up on that goes on after all is given its room anew', async () => {
      const total = { 'oc-total-length': '20' };
      assertEquals(await app('MKCOL', '/late'), 201);
      assertEquals(await app('PUT', '/late/1', total, bytes(5)), 201);
      await new Promise((resolve) => setTimeout(resolve, 20));
      await write('/etc/config', `export CFG_UPLOAD_RESERVE_GB='1000000000'\nexport CFG_UPLOAD_EXPIRES_HOURS='0.000001'\n`);
      assertEquals(await app('PUT', '/late/2', total, bytes(5)), 201);
      assertEquals((await tiersOf(`${piecesAt('late')}/2`))[0], 'safe');
      await reserve(0.000001);
      assertEquals(await app('DELETE', '/late'), 204);
    });

    await t.step('each piece keeps the upload from expiring, and it is removed whole', async () => {
      const service = await Deno.readTextFile(new URL('../../../builtin/core/services/upload-reaper/start.sh', import.meta.url));
      const pass = service.slice(service.indexOf('  find '), service.indexOf('  sleep ')).replaceAll('$minutes', '5').replaceAll('$UPLOAD_SPOOL_PATH', '/var/spool/uploads');
      const shell = await harness.openShell();
      /** Do `work` as if it were an hour ago. */
      const anHourAgo = async (work: () => Promise<unknown>) => {
        const { now } = Date;
        Date.now = () => now() - HOUR;
        try {
          await work();
        } finally {
          Date.now = now;
        }
      };
      for (const headers of [{ 'oc-total-length': '20' }, {}] as Record<string, string>[]) {
        await anHourAgo(async () => {
          assertEquals(await app('MKCOL', '/slow'), 201);
          assertEquals(await app('PUT', '/slow/1', headers, bytes(5)), 201);
          assertEquals(await app('MKCOL', '/abandoned'), 201);
          assertEquals(await app('PUT', '/abandoned/1', headers, bytes(5)), 201);
        });
        assertEquals(await app('PUT', '/slow/2', headers, bytes(5)), 201);
        assertEquals((await shell.runAndCapture(pass)).stderr, '');
        assertEquals((await vfs.children(ADMIN_ACCESS, piecesAt('slow'))).map(({ name }) => name).sort(), ['1', '2']);
        assertEquals(await vfs.exists(ADMIN_ACCESS, piecesAt('abandoned')), false);
        assertEquals(await app('DELETE', '/slow'), 204);
      }
      await shell.close();
    });

    await t.step('a reserve of 0 is one', async () => {
      const [{ freeBytes }] = await sampleDisk([{ tier: 'volatile', path: roots.volatile }]);
      await write('/etc/config', `export CFG_UPLOAD_RESERVE_GB='0'\nexport CFG_UPLOAD_SPOOL_GB='1000000000'\n`);
      const location = await begin('zero.bin', freeBytes - Math.floor(Math.min(8 * GB, freeBytes / 4)));
      assertEquals((await tiersOf(spoolFile(location)))[0], 'volatile');
      await send('DELETE', location, {});
      await reserve(0.000001);
    });

    await t.step('no spool file stays open when what it holds is not stored', async () => {
      // Refused before a byte is read
      assertEquals(await app('MKCOL', '/refused'), 201);
      assertEquals(await app('PUT', '/refused/1', { 'oc-total-length': '9' }, bytes(9)), 201);
      const onto = { destination: 'http://ein.example/remote.php/dav/files/admin/film.bin', overwrite: 'F' };
      assertEquals(await app('MOVE', '/refused/.file', onto), 412);
      assertEquals(await app('DELETE', '/refused'), 204);

      // Given up on while it is being opened, and after a part is read
      await vfs.create(ADMIN_ACCESS, 'file', '/tmp', 'held.bin', { props: { tier: 'volatile' } });
      await write('/tmp/held.bin', bytes(3_000_000));
      for (const parts of [0, 1]) {
        const content = spoolContent(vfs, [{ path: '/tmp/held.bin', size: 3_000_000 }]);
        const reader = content.stream.getReader();
        for (let i = 0; i < parts; i++) await reader.read();
        const reading = reader.read().catch(() => {});
        content.close();
        await reading;
      }

      // The file it goes to cannot be written
      const open = vfs.open.bind(vfs);
      vfs.open = (access, ref, opts) => ref === '/tmp/unwritable.bin' && opts?.mode === 'w' ? Promise.reject(new Error('read-only')) : open(access, ref, opts);
      try {
        const location = await begin('unwritable.bin', 100);
        assertEquals((await patch(location, 0, bytes(100))).status, 500);
      } finally {
        vfs.open = open;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      assertEquals(await openUnder(roots.volatile), []);
    });

    await t.step('one begun before the update goes on where it is', async () => {
      const id = '01JFX7Q2M8K4T6V9B3N5R0WD1C';
      const upload = { dir: '/tmp', name: 'before.bin', length: 5000, metadata: '' };
      await vfs.create(ADMIN_ACCESS, 'file', SPOOL, id, { props: { mode: 0o600 }, attrs: { name: id, upload } });
      assertEquals((await patch(`/upload/${id}`, 0, bytes(5000).subarray(0, 2000))).status, 204);
      assertEquals(await tiersOf(`${SPOOL}/${id}`), [undefined, 'safe']);
      assertEquals((await patch(`/upload/${id}`, 2000, bytes(5000).subarray(2000))).status, 204);
      assertEquals(await read('/tmp/before.bin'), bytes(5000));

      await vfs.create(ADMIN_ACCESS, 'directory', SPOOL, 'pieces-account-six', { attrs: { uploadLength: 20 } });
      await write(`${piecesAt('six')}/1`, bytes(10));
      assertEquals(await app('PUT', '/six/2', { 'oc-total-length': '20' }, bytes(10)), 201);
      assertEquals(await tiersOf(`${piecesAt('six')}/2`), ['safe', 'safe']);
    });

    await t.step('on the safe tier when there is no disk beside it', async () => {
      const body = await holdBody({ vfs, env: { ...env, EIN_VOLATILE_FILE_ROOT_PATH: roots.safe } }, ADMIN_ACCESS.uid, new Blob(['x']).stream(), 1);
      assertEquals((await vfs.get(ADMIN_ACCESS, body.path)).props.tier, 'safe');
      await body.drop();
      assert(!await vfs.exists(ADMIN_ACCESS, body.path));
    });
  } finally {
    await harness.stop();
    for (const root of Object.values(roots)) await Deno.remove(root, { recursive: true });
  }
});

Deno.test('a write the disk takes only a part of goes on with the rest', async () => {
  const root = await Deno.makeTempDir({ prefix: 'ein-short-' });
  const registry = new DiskFileRegistry({ rootPath: root });
  await registry.init();
  const { write } = Deno.FsFile.prototype;
  try {
    const handle = await registry.open('01JFX7Q2M8K4T6V9B3N5R0WD1C', {}, 'w');
    Deno.FsFile.prototype.write = function (data: Uint8Array) {
      return write.call(this, data.subarray(0, 700));
    };
    assertEquals(await handle.write(bytes(3000)), 3000);
    Deno.FsFile.prototype.write = () => Promise.resolve(0);
    await assertRejects(() => handle.write(bytes(10)), Error, 'the disk took 0 of 10 bytes');
    Deno.FsFile.prototype.write = write;
    const { path } = await handle.stat();
    await handle.close();
    assertEquals(await Deno.readFile(path!), bytes(3000));
  } finally {
    Deno.FsFile.prototype.write = write;
    await registry.dispose();
    await Deno.remove(root, { recursive: true });
  }
});
