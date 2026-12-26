/**
 * `volatile-check`: a rendition whose bytes are gone, or are not as long as its node says, becomes
 * an empty node marked `lostAt`, and writing it again, or its own bytes back in place, takes the mark
 * off. A check that met a file being written is not whole. Originals, versions and
 * the renditions whose bytes are there are left as they are; a dry run marks nothing, a folder
 * that cannot be written marks nothing, and `--if-due` looks again only a week after, or where the
 * folder has no record of a check. Until a lost or cut rendition is marked, a copy of its photo marks its own.
 */

import { assert, assertEquals, assertMatch, assertRejects } from '@std/assert';
import { join } from '@std/path';
import type { VolatileCheck } from '../../../../../lib/api/mod.ts';
import { ADMIN_ACCESS } from '../../../../../lib/access/mod.ts';
import { createTestContext, testCommands } from '../../../../../testing/mod.ts';

/** With the store at the root, and mounted there as in a running EiN. */
for (const rootMount of [false, true]) {
  Deno.test({ name: `volatile-check${rootMount ? ' in a mount' : ''}`, sanitizeResources: false, sanitizeOps: false }, async (t) => {
    const root = await Deno.makeTempDir({ prefix: 'ein-volatile-' });
    const testCtx = createTestContext({ fileRoot: root, rootMount });
    const { vfs, baseUrl } = await testCtx.setup();
    const { cookie } = await testCtx.harness.createHttpSession();
    const client = await testCtx.server.createShellClient();
    const cmd = testCommands(client);
    const check = (flags = '') => client.execJson<VolatileCheck>(`EIN_VOLATILE_FILE_ROOT_PATH=${root} volatile-check ${flags}`);
    const get = async (path: string) => await vfs.get<{ size?: number; sha256?: string; lostAt?: string; lostSize?: number }>(ADMIN_ACCESS, path);
    const stored = async (path: string) => {
      const { id } = await get(path);
      return join(root, id.slice(-2), id);
    };
    const write = async (path: string, text: string) => {
      const handle = await vfs.open(ADMIN_ACCESS, path, { mode: 'w' });
      await handle.write(new TextEncoder().encode(text));
      await handle.close();
    };
    const make = async (path: string, attrs: Record<string, unknown>) => {
      await cmd.shouldSucceed(`mkdir -p ${path.slice(0, path.lastIndexOf('/'))}`);
      await vfs.create(ADMIN_ACCESS, 'file', path.slice(0, path.lastIndexOf('/')), path.slice(path.lastIndexOf('/') + 1), { attrs });
      await write(path, 'the bytes');
      await vfs.update(ADMIN_ACCESS, path, { attrs });
    };
    /** The bytes replaced by hand, as long ago as `hours`. */
    const cut = async (path: string, hours: number, text = 'the') => {
      const at = new Date(Date.now() - hours * 3600_000);
      await Deno.writeTextFile(await stored(path), text);
      await Deno.utime(await stored(path), at, at);
    };

    try {
      await make('/p/boat.jpg', { mimetype: 'image/jpeg' });
      const sourceId = (await get('/p/boat.jpg')).id;
      for (const name of ['kept', 'gone', 'cut', 'cut-now']) await make(`/p/thumbs/${name}.avif`, { mimetype: 'image/avif', sourceId });
      await make('/p/versions/boat.raw', { mimetype: 'image/x-raw' });
      await vfs.update(ADMIN_ACCESS, '/p/versions/boat.raw', { attrs: { sourceId, frozen: true } });
      await Deno.remove(await stored('/p/thumbs/gone.avif'));
      await cut('/p/thumbs/cut.avif', 1);
      await cut('/p/thumbs/cut-now.avif', 0);

      await t.step('a dry run counts the lost and marks nothing', async () => {
        assertEquals(await check('-n'), { checked: 4, lost: 2, back: 0, failed: 0, complete: false });
        assertEquals((await get('/p/thumbs/gone.avif')).attrs.size, 9);
        assert(!await Deno.stat(join(root, '.ein-checked')).catch(() => undefined));
      });

      await t.step('a lost rendition is a 404 before it is marked', async () => {
        const response = await fetch(`${baseUrl}/file/p/thumbs/gone.avif`, { headers: { cookie } });
        await response.body?.cancel();
        assertEquals([response.status, response.headers.get('etag'), response.headers.get('cache-control')], [404, null, null]);
      });

      await t.step('a photo or its album copies with a rendition that is lost and not marked, as an empty one marked lost', async () => {
        await make('/album/boat.jpg', { mimetype: 'image/jpeg' });
        const { id } = await get('/album/boat.jpg');
        for (const name of ['kept', 'gone']) await make(`/album/boat.jpg/thumbnails/${name}.avif`, { mimetype: 'image/avif', sourceId: id });
        await Deno.remove(await stored('/album/boat.jpg/thumbnails/gone.avif'));
        for (const [from, to, photo] of [['/album', '/album2', '/album2/boat.jpg'], ['/album/boat.jpg', '/boat2.jpg', '/boat2.jpg']]) {
          await cmd.shouldSucceed(`cp -r ${from} ${to}`);
          const { attrs, props } = await vfs.get<{ size?: number; sourceId?: string; lostAt?: string; lostSize?: number }>(ADMIN_ACCESS, `${photo}/thumbnails/gone.avif`);
          assertEquals([attrs.size, attrs.lostSize, attrs.sourceId, props.tier], [0, 9, (await get(photo)).id, undefined]);
          assertMatch(attrs.lostAt!, /^\d{4}-/);
          assertEquals(await Deno.readTextFile(await stored(`${photo}/thumbnails/kept.avif`)), 'the bytes');
        }
        assertEquals((await get('/album/boat.jpg/thumbnails/gone.avif')).attrs.size, 9);
        await cmd.shouldFail('cp -r /album/boat.jpg/thumbnails /thumbs');
        assertEquals(await vfs.exists(ADMIN_ACCESS, '/thumbs'), false);
        await cmd.shouldSucceed('rm -r /album /album2 /boat2.jpg');
        await Deno.remove(await stored('/p/boat.jpg'));
        await Deno.remove(await stored('/p/versions/boat.raw'));
      });

      await t.step('a rendition cut short is marked lost in the copy, marked itself or not, and one being written is not', async () => {
        await make('/album/boat.jpg', { mimetype: 'image/jpeg' });
        const { id } = await get('/album/boat.jpg');
        for (const name of ['kept', 'cut', 'empty', 'cut-now']) await make(`/album/boat.jpg/thumbnails/${name}.avif`, { mimetype: 'image/avif', sourceId: id });
        await cut('/album/boat.jpg/thumbnails/cut.avif', 1);
        await cut('/album/boat.jpg/thumbnails/empty.avif', 1, '');
        await cut('/album/boat.jpg/thumbnails/cut-now.avif', 0);
        await cmd.shouldSucceed('cp -r /album /album2');
        for (const name of ['cut', 'empty']) {
          const source = (await get(`/album/boat.jpg/thumbnails/${name}.avif`)).attrs;
          const { attrs } = await get(`/album2/boat.jpg/thumbnails/${name}.avif`);
          assertEquals([source.size, source.lostAt], [9, undefined], name);
          assertEquals([attrs.size, attrs.lostSize, attrs.sha256], [0, 9, source.sha256], name);
          assertMatch(attrs.lostAt!, /^\d{4}-/);
        }
        for (const [name, size] of [['kept', 9], ['cut-now', 3]]) {
          const { attrs } = await get(`/album2/boat.jpg/thumbnails/${name}.avif`);
          assertEquals([attrs.size, attrs.lostAt], [size, undefined], `${name}`);
        }

        // Marked, as a check leaves them: one still cut, and one whose bytes are there again.
        for (const name of ['cut', 'kept']) {
          await vfs.update(ADMIN_ACCESS, `/album/boat.jpg/thumbnails/${name}.avif`, { attrs: { size: 0, lostAt: '2026-01-01T00:00:00.000Z', lostSize: 9 } });
        }
        await cmd.shouldSucceed('cp -r /album /album3');
        const marked = (await get('/album3/boat.jpg/thumbnails/cut.avif')).attrs;
        assertEquals([marked.size, marked.lostSize], [0, 9]);
        assertMatch(marked.lostAt!, /^\d{4}-/);
        const back = (await get('/album3/boat.jpg/thumbnails/kept.avif')).attrs;
        assertEquals([back.size, back.lostAt, back.lostSize], [9, undefined, undefined]);
        await cmd.shouldSucceed('rm -r /album /album2 /album3');
      });

      await t.step('a lost rendition by itself, and a tree with an original or a version that is lost, are not copied', async () => {
        await cmd.shouldFail('cp /p/thumbs/gone.avif /alone.avif');
        await cmd.shouldSucceed('mkdir -p /lost-original /lost-version');
        await make('/lost-original/boat.jpg', { mimetype: 'image/jpeg' });
        await Deno.remove(await stored('/lost-original/boat.jpg'));
        await make('/lost-version/boat.raw', { mimetype: 'image/x-raw' });
        await vfs.update(ADMIN_ACCESS, '/lost-version/boat.raw', { attrs: { sourceId, frozen: true } });
        await Deno.remove(await stored('/lost-version/boat.raw'));
        for (const name of ['original', 'version']) {
          await cmd.shouldFail(`cp -r /lost-${name} /copy`);
          assertEquals(await vfs.exists(ADMIN_ACCESS, '/copy'), false);
        }
        assertEquals(await vfs.exists(ADMIN_ACCESS, '/alone.avif'), false);
        await cmd.shouldSucceed('rm -r /lost-original /lost-version');
      });

      await t.step('a folder that cannot be written marks nothing', async () => {
        await cmd.shouldFail('EIN_VOLATILE_FILE_ROOT_PATH=/nowhere/renditions volatile-check');
        assertEquals((await get('/p/thumbs/gone.avif')).attrs.size, 9);
      });

      await t.step('the lost renditions are empty nodes with the mark, and nothing else changes', async () => {
        assertEquals(await check(), { checked: 4, lost: 2, back: 0, failed: 0, complete: false });
        for (const name of ['gone', 'cut']) {
          const { attrs } = await get(`/p/thumbs/${name}.avif`);
          assertEquals([attrs.size, attrs.lostSize], [0, 9]);
          assertMatch(attrs.lostAt!, /^\d{4}-/);
        }
        for (const path of ['/p/thumbs/kept.avif', '/p/thumbs/cut-now.avif', '/p/boat.jpg', '/p/versions/boat.raw']) {
          const { attrs } = await get(path);
          assertEquals([attrs.size, attrs.lostAt], [9, undefined], path);
        }
      });

      await t.step('a rendition still lost is marked anew, and one whose bytes are back is as it was', async () => {
        const { attrs } = await get('/p/thumbs/gone.avif');
        await write('/p/thumbs/cut-now.avif', 'the bytes');
        assertEquals(await check(), { checked: 4, lost: 2, back: 0, failed: 0, complete: true });
        assert((await get('/p/thumbs/gone.avif')).attrs.lostAt! > attrs.lostAt!);

        await Deno.writeTextFile(await stored('/p/thumbs/gone.avif'), 'the bytes');
        assertEquals(await check(), { checked: 4, lost: 1, back: 1, failed: 0, complete: true });
        const back = (await get('/p/thumbs/gone.avif')).attrs;
        assertEquals([back.size, back.sha256, back.lostAt, back.lostSize], [9, attrs.sha256, undefined, undefined]);
      });

      await t.step('an empty write leaves the mark', async () => {
        await write('/p/thumbs/cut.avif', '');
        assertMatch((await get('/p/thumbs/cut.avif')).attrs.lostAt!, /^\d{4}-/);
      });

      await t.step('writing one again, or file-sync of its bytes, takes the mark off', async () => {
        await write('/p/thumbs/gone.avif', 'made again');
        await Deno.writeTextFile(await stored('/p/thumbs/cut.avif'), 'made again');
        await cmd.shouldSucceed('file-sync /p/thumbs/cut.avif');
        for (const name of ['gone', 'cut']) {
          const { attrs } = await get(`/p/thumbs/${name}.avif`);
          assertEquals([attrs.size, attrs.lostAt, attrs.lostSize], [10, undefined, undefined]);
        }
      });

      await t.step('--if-due waits a week, and not where the folder has no record', async () => {
        await Deno.remove(await stored('/p/thumbs/gone.avif'));
        const waits = await check('--if-due');
        assertEquals([waits.checked, waits.complete], [0, false]);
        assertMatch(waits.checkedAt!, /^\d{4}-/);

        await Deno.writeTextFile(join(root, '.ein-checked'), new Date(Date.now() - 8 * 24 * 3600_000).toISOString());
        assertEquals((await check('--if-due')).lost, 1);
        await Deno.remove(join(root, '.ein-checked'));
        assertEquals(await check('--if-due'), { checked: 4, lost: 1, back: 0, failed: 0, complete: true });
      });

      await t.step('--if-due looks again where a file was marked after the folder was checked', async () => {
        await Deno.writeTextFile(join(root, '.ein-checked'), new Date(Date.now() - 24 * 3600_000).toISOString());
        assertEquals((await check('--if-due')).checked, 4);
        assertEquals((await check('--if-due')).checked, 0);
      });

      await t.step('a volatile file whose bytes are gone can be rewritten, and an original cannot', async () => {
        await vfs.create(ADMIN_ACCESS, 'file', '/p', 'cache.json', { props: { tier: 'volatile' }, attrs: { mimetype: 'application/json' } });
        await write('/p/cache.json', '{"a":1}');
        await Deno.remove(await stored('/p/cache.json'));
        let before: string | undefined;
        assertEquals(await vfs.rewrite(ADMIN_ACCESS, '/p/cache.json', (text) => (before = text, '{"b":2}')), true);
        assertEquals([before, (await get('/p/cache.json')).attrs.size], ['', 7]);
        assertEquals(await Deno.readTextFile(await stored('/p/cache.json')), '{"b":2}');
        await assertRejects(() => vfs.rewrite(ADMIN_ACCESS, '/p/boat.jpg', () => 'other'));
      });

      await t.step('only administrators run it', async () => {
        await cmd.shouldSucceed('user-create anna');
        await cmd.shouldSucceed('user-passwd anna --new-password secret1');
        const anna = await testCtx.server.createShellClient({ username: 'anna', password: 'secret1' });
        try {
          await testCommands(anna).shouldFail('volatile-check');
        } finally {
          anna.close();
        }
      });
    } finally {
      client.close();
      await testCtx.teardown();
      await Deno.remove(root, { recursive: true });
    }
  });
}
