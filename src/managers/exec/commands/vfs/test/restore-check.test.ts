/**
 * `restore-check`: after a database went back to an earlier moment than its files, the stored files
 * that no node has are put in a folder with their bytes and ids, the files whose bytes are gone are
 * named, and a file written since gets the size and hash of what it holds. Renditions, files that
 * agree and those being written are left as they are, and without `--apply` everything is. The node of
 * a file whose bytes were moved to the other tier on disk since gets that tier.
 */

import { assert, assertEquals, assertRejects, assertStringIncludes } from '@std/assert';
import { dirname, join } from '@std/path';
import { ulid } from '@std/ulid';
import { createHash } from 'node:crypto';
import { ADMIN_ACCESS, GUEST_ACCESS } from '../../../../../lib/access/mod.ts';
import type { RestoreCheck } from '../../../../../lib/api/mod.ts';
import { createTestContext, testCommands } from '../../../../../testing/mod.ts';
import type { FileTier } from '../../../../../registries/file/tier.ts';
import { NodeAccessDeniedError, NodeInvalidOperationError } from '../../../../../vfs/errors.ts';

const HOUR_MS = 3600_000;
const sha = (body: string | Uint8Array) => createHash('sha256').update(body).digest('hex');

/** With the store at the root, and mounted there as in a running EiN. */
for (const rootMount of [false, true]) {
  Deno.test({ name: `restore-check${rootMount ? ' in a mount' : ''}`, sanitizeResources: false, sanitizeOps: false }, async (t) => {
    const fileRoot = await Deno.makeTempDir({ prefix: 'ein-disk-' });
    const volatileRoot = await Deno.makeTempDir({ prefix: 'ein-volatile-' });
    const testCtx = createTestContext({ fileRoot, volatileRoot, rootMount });
    const { vfs } = await testCtx.setup();
    const client = await testCtx.server.createShellClient();
    const cmd = testCommands(client);
    /** Its missing files by path: it lists them by id, which is in no order for two made in one millisecond. */
    const check = async (flags = '') => {
      const result = await client.execJson<RestoreCheck>(`restore-check ${flags}`);
      return { ...result, missing: result.missing.toSorted() };
    };
    const get = async (path: string) => await vfs.get<{ size?: number; sha256?: string; mimetype?: string }>(ADMIN_ACCESS, path);
    const stored = (id: string, root = fileRoot) => join(root, id.slice(-2), id);
    /** Bytes of an id on a tier, written so many hours from now. */
    const store = async (id: string, body: string | Uint8Array, hours = -1, root = fileRoot) => {
      await Deno.mkdir(dirname(stored(id, root)), { recursive: true });
      await Deno.writeFile(stored(id, root), typeof body === 'string' ? new TextEncoder().encode(body) : body);
      const at = new Date(Date.now() + hours * HOUR_MS);
      await Deno.utime(stored(id, root), at, at);
    };
    const make = async (path: string, body: string, attrs: Record<string, unknown> = {}) => {
      const at = path.lastIndexOf('/');
      const { id } = await vfs.create(ADMIN_ACCESS, 'file', path.slice(0, at), path.slice(at + 1), {
        attrs: { mimetype: 'text/plain', ...attrs, size: body.length, sha256: sha(body) },
      });
      await store(id, body, -1, attrs.sourceId ? volatileRoot : fileRoot);
      return id;
    };
    /** Made five hours ago, before the bytes `store` writes. */
    const makeEarlier = async (path: string, body: string) => {
      const now = Date.now;
      Date.now = () => now() - 5 * HOUR_MS;
      return await make(path, body).finally(() => Date.now = now);
    };
    const empty = { checked: 0, unowned: { files: 0, bytes: 0 }, adopted: 0, moved: [], missing: [], changed: [], damaged: [], failed: 0, complete: true };

    try {
      const before = (await check()).checked;
      await cmd.shouldSucceed('mkdir /album /inbox && chown 1234:1234 /inbox');
      const kept = await make('/album/kept.txt', 'KEPT');
      await make('/album/kept.txt/small.txt', 'SMALL', { sourceId: kept });
      const lostRendition = await make('/album/kept.txt/lost.txt', 'LOST', { sourceId: kept });
      await Deno.remove(stored(lostRendition, volatileRoot));

      await t.step('files and nodes of one moment agree', async () => {
        assertEquals(await check(), { ...empty, checked: before + 3 });
      });

      const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, ...new Uint8Array(20)]);
      const later = ulid(Date.parse('2026-12-25T10:00:00Z'));
      const text = ulid(Date.parse('2026-12-26T10:00:00Z'));
      const arriving = ulid();
      await store(later, jpeg);
      await Deno.chmod(stored(later), 0o444);
      await store(text, 'LATER');
      await store(arriving, 'ARRIVING', 0);
      await store(ulid(), '');
      await Deno.mkdir(join(fileRoot, 'albums'));
      await Deno.writeTextFile(join(fileRoot, 'albums', 'boat.jpg'), 'a second name');
      await Deno.mkdir(join(fileRoot, 'xt'));
      await Deno.writeTextFile(join(fileRoot, 'xt', 'notes.txt'), 'not of EiN');

      const gone = await make('/album/gone.txt', 'GONE');
      await Deno.remove(stored(gone));
      const emptied = await make('/album/emptied.txt', 'EMPTIED');
      await store(emptied, '');
      const longer = await makeEarlier('/album/longer.txt', 'SHORT');
      await store(longer, 'NOT SHORT ANY MORE');
      const found = {
        ...empty,
        complete: false,
        checked: before + 6,
        unowned: { files: 2, bytes: jpeg.length + 5 },
        missing: ['/album/emptied.txt', '/album/gone.txt'],
        changed: ['/album/longer.txt'],
      };

      await t.step('a dry run says what does not agree and changes nothing', async () => {
        assertEquals(await check(), found);
        assertEquals([await vfs.exists(ADMIN_ACCESS, later), (await get('/album/longer.txt')).attrs.size], [false, 5]);
        const output = String((await client.exec('restore-check -v', { json: false })).data);
        for (const part of ['missing /album/gone.txt', 'changed /album/longer.txt', `no node ${later}`, '2 stored file(s) without a node', 'not all: run it again']) {
          assertStringIncludes(output, part);
        }
      });

      await t.step('--apply wants a folder, below one that is there', async () => {
        await cmd.shouldFail('restore-check --apply');
        await cmd.shouldFail('restore-check --apply --to /nowhere/restored');
        await cmd.shouldFail('restore-check --apply --to /album/kept.txt');
        assertEquals(await vfs.exists(ADMIN_ACCESS, later), false);
      });

      await t.step('the files without a node are in the folder, their bytes where they were', async () => {
        assertEquals(await check('--apply --to /inbox/restored'), { ...found, adopted: 2, folder: '/inbox/restored' });
        const folder = await get('/inbox/restored');
        assertEquals([folder.props.uid, folder.props.gid, folder.props.mode & 0o777], [1234, 1234, 0o700]);

        const picture = await get(`/inbox/restored/2026-12-25 ${later}.jpg`);
        assertEquals([picture.id, picture.attrs.size, picture.attrs.sha256, picture.attrs.mimetype], [later, jpeg.length, sha(jpeg), 'image/jpeg']);
        assertEquals([picture.props.uid, picture.props.gid, picture.props.mode & 0o007], [1234, 1234, 0]);
        assertEquals([...await Deno.readFile(stored(later))], [...jpeg]);
        assertStringIncludes(String((await client.exec(`cat "/inbox/restored/2026-12-26 ${text}.txt"`, { json: false })).data), 'LATER');

        const longerNow = await get('/album/longer.txt');
        assertEquals([longerNow.attrs.size, longerNow.attrs.sha256], [18, sha('NOT SHORT ANY MORE')]);
        assertEquals((await get('/album/gone.txt')).attrs.size, 4);
      });

      await t.step('a second run puts nothing there again', async () => {
        assertEquals(await check('--apply --to /inbox/restored'), {
          ...empty,
          checked: before + 8,
          complete: false,
          missing: ['/album/emptied.txt', '/album/gone.txt'],
        });
      });

      await t.step('a file written since with as many bytes is told by its hash', async () => {
        const swapped = await makeEarlier('/album/swapped.txt', 'BEFORE');
        assertEquals((await check()).changed, []);
        await store(swapped, 'SINCE!');
        assertEquals((await check()).changed, ['/album/swapped.txt']);
        assertEquals((await check('--apply --to /inbox/restored')).changed, ['/album/swapped.txt']);
        assertEquals((await get('/album/swapped.txt')).attrs.sha256, sha('SINCE!'));
        assertEquals((await check()).changed, []);
      });

      await t.step('an upload that was going on is recorded, and a damaged file is only named', async () => {
        const { id: arrived } = await vfs.create(ADMIN_ACCESS, 'file', '/album', 'arrived.txt', { attrs: {} });
        await vfs.create(ADMIN_ACCESS, 'file', '/album', 'never.txt', { attrs: {} });
        await store(arrived, 'ALL OF IT');
        const cut = await make('/album/cut.txt', 'A WHOLE FILE');
        await store(cut, 'A WH');
        const { changed, damaged, missing } = await check('--apply --to /inbox/restored');
        assertEquals([changed, damaged, missing], [['/album/arrived.txt'], ['/album/cut.txt'], ['/album/emptied.txt', '/album/gone.txt']]);
        const { attrs } = await get('/album/arrived.txt');
        assertEquals([attrs.size, attrs.sha256], [9, sha('ALL OF IT')]);
        assertEquals((await get('/album/cut.txt')).attrs.sha256, sha('A WHOLE FILE'));
      });

      await t.step('a file moved to another tier since is found there, and its node names that tier', async () => {
        /** A file whose node names, or leads to, one tier, with `bytes` on another. */
        const moved = async (path: string, on: string, { bytes = 'MOVED', tier, ...attrs }: { bytes?: string; tier?: FileTier; frozen?: boolean; sourceId?: string } = {}) => {
          const at = path.lastIndexOf('/');
          const { id } = await vfs.create(ADMIN_ACCESS, 'file', path.slice(0, at), path.slice(at + 1), {
            props: { tier },
            attrs: { mimetype: 'text/plain', ...attrs, size: 5, sha256: sha('MOVED') },
          });
          for (const root of [fileRoot, volatileRoot]) await Deno.remove(stored(id, root)).catch(() => {});
          await store(id, bytes, -1, on);
          return id;
        };
        const tierAt = async (path: string) => (await get(path)).props.tier;
        const read = async (path: string) => await new Response((await vfs.open(ADMIN_ACCESS, path, { mode: 'r' })).readable).text();

        const away = await moved('/album/away.txt', volatileRoot);
        const emptyLeft = await moved('/album/empty-left.txt', volatileRoot, { tier: 'safe' });
        await store(emptyLeft, '');
        const back = await moved('/album/back.txt', fileRoot, { tier: 'volatile', frozen: true });
        const rendition = await moved('/album/kept.txt/rendition.txt', fileRoot, { sourceId: kept });
        const version = await moved('/album/kept.txt/version.txt', volatileRoot, { sourceId: kept, frozen: true });
        const other = await moved('/album/other.txt', volatileRoot, { bytes: 'OTHER' });
        // Moved and then edited, which left an empty file or nothing behind
        await moved('/album/edited.txt', fileRoot, { tier: 'volatile', bytes: 'MOVED AND EDITED' });
        const touched = await moved('/album/touched.txt', fileRoot, { tier: 'volatile', bytes: 'MOVED AND EDITED' });
        await store(touched, '', -1, volatileRoot);
        // Nothing makes it again, and it is nowhere
        await Deno.remove(stored(await moved('/album/lost.txt', volatileRoot, { tier: 'volatile' }), volatileRoot));
        // A part of it is where its node says, older than the node and newer
        const part = await moved('/album/part.txt', volatileRoot);
        await store(part, 'MO');
        const now = Date.now;
        Date.now = () => now() - 5 * HOUR_MS;
        const newer = await moved('/album/newer.txt', volatileRoot);
        const even = await moved('/album/even.txt', volatileRoot).finally(() => Date.now = now);
        // As long as the node says, and not what it tells of
        await store(even, 'NEWER');
        await store(newer, 'NEWER BYTES');
        // Damaged, with other bytes left on the other tier
        const strays = await moved('/album/strays.txt', volatileRoot, { bytes: 'STRAY BYTES' });
        await store(strays, 'MO');
        const paths = ['/album/away.txt', '/album/back.txt', '/album/empty-left.txt', '/album/kept.txt/rendition.txt', '/album/kept.txt/version.txt', '/album/part.txt'];
        const tiers = async () => await Promise.all(paths.map(tierAt));
        /** One that failed for a file answers all the same, which a shell passes on. */
        const run = async (flags: string) => {
          const answer = await client.execJson<RestoreCheck>(`restore-check ${flags} || true`);
          return { moved: answer.moved.toSorted(), missing: answer.missing.toSorted(), damaged: answer.damaged.toSorted(), failed: answer.failed };
        };
        const missing = ['/album/emptied.txt', '/album/gone.txt', '/album/lost.txt'];

        const dry = await run('');
        assertEquals([dry.moved, dry.missing, dry.failed], [paths, missing, 5]);
        assertEquals(await tiers(), [undefined, 'volatile', 'safe', undefined, undefined, undefined]);

        const applied = await run('--apply --to /inbox/restored');
        assertEquals([applied.moved, applied.missing, applied.failed], [paths, missing, 5]);
        assertEquals([applied.damaged, (await get('/album/even.txt')).attrs.sha256], [['/album/cut.txt', '/album/strays.txt'], sha('MOVED')]);
        assertEquals(await tiers(), ['volatile', 'safe', 'volatile', 'safe', 'safe', 'volatile']);
        assertEquals([(await get('/album/newer.txt')).attrs.sha256, await Deno.readTextFile(stored(newer))], [sha('MOVED'), 'NEWER BYTES']);
        for (const path of paths) assertEquals(await read(path), 'MOVED');
        // Where they were, but for the version, which is with the originals now
        for (const [id, root] of [[away, volatileRoot], [emptyLeft, volatileRoot], [back, fileRoot], [rendition, fileRoot], [version, fileRoot]]) {
          assertEquals(await Deno.readTextFile(stored(id, root)), 'MOVED');
        }
        assertEquals((await Deno.stat(stored(back))).mode! & 0o222, 0);
        assertEquals([await tierAt('/album/other.txt'), await Deno.readTextFile(stored(other, volatileRoot))], [undefined, 'OTHER']);

        assertEquals((await run('')).moved, []);
        await assertRejects(() => vfs.recordTier({ ...GUEST_ACCESS, uid: 1234, gid: 1234, gids: [1234] }, '/album/away.txt'), NodeAccessDeniedError);
        await assertRejects(() => vfs.recordTier(ADMIN_ACCESS, '/album/other.txt', { dryRun: true }), NodeInvalidOperationError);
        assertEquals(await vfs.recordTier(ADMIN_ACCESS, '/album/gone.txt'), undefined);
      });

      await t.step('only an administrator lists or adopts, and never a file that has a node', async () => {
        await assertRejects(() => vfs.adoptFile(ADMIN_ACCESS, kept, '/inbox', () => 'twice'), NodeInvalidOperationError);
        await assertRejects(() => vfs.adoptFile({ ...GUEST_ACCESS, uid: 1234, gid: 1234, gids: [1234] }, arriving, '/inbox', () => 'mine'), NodeAccessDeniedError);
        await assertRejects(async () => {
          for await (const _file of vfs.unownedFiles(GUEST_ACCESS)) assert(false);
        }, NodeAccessDeniedError);
      });
    } finally {
      client.close();
      await testCtx.teardown();
      for (const root of [fileRoot, volatileRoot]) await Deno.remove(root, { recursive: true });
    }
  });
}
