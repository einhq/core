/**
 * `tier-repair`: a version whose bytes are on the volatile tier alone, and a rendition apart from the
 * file it was made from, are put on the safe tier and say so. Renditions below their file, versions
 * that read as they should, files whose bytes are nowhere and those being written are left as they
 * are, and without `--apply` everything is.
 */

import { assertEquals, assertMatch } from '@std/assert';
import { dirname, join } from '@std/path';
import { createHash } from 'node:crypto';
import type { TierRepair } from '../../../../../lib/api/mod.ts';
import { ADMIN_ACCESS } from '../../../../../lib/access/mod.ts';
import { createTestContext, testCommands } from '../../../../../testing/mod.ts';

const HOUR_MS = 3600_000;

/** With the store at the root, and mounted there as in a running EiN. */
for (const rootMount of [false, true]) {
  Deno.test({ name: `tier-repair${rootMount ? ' in a mount' : ''}`, sanitizeResources: false, sanitizeOps: false }, async (t) => {
    const fileRoot = await Deno.makeTempDir({ prefix: 'ein-disk-' });
    const volatileRoot = await Deno.makeTempDir({ prefix: 'ein-volatile-' });
    const testCtx = createTestContext({ fileRoot, volatileRoot, rootMount });
    const { vfs } = await testCtx.setup();
    const client = await testCtx.server.createShellClient();
    const cmd = testCommands(client);
    const repair = (flags = '') => client.execJson<TierRepair>(`tier-repair ${flags}`);
    const get = async (path: string) => await vfs.get<{ size?: number; frozen?: boolean; sourceId?: string }>(ADMIN_ACCESS, path);
    const stored = (root: string, id: string) => join(root, id.slice(-2), id);
    /** What each tier's folder has for a file. */
    const tiers = async (path: string) => {
      const { id } = await get(path);
      const [safe, volatile] = await Promise.all([fileRoot, volatileRoot].map((root) => Deno.readTextFile(stored(root, id)).catch(() => undefined)));
      return { safe, volatile };
    };
    const read = async (path: string) => {
      const handle = await vfs.open(ADMIN_ACCESS, path, { mode: 'r' });
      try {
        return await new Response(handle.readable).text();
      } finally {
        await handle.close();
      }
    };
    /**
     * A file with its bytes written an hour ago on the safe tier, or for one made from `sourceId` on
     * the volatile tier, or on the tier named in `on`, whatever tier `attrs` have them read from.
     */
    const make = async (path: string, body: string, sourceId?: string, attrs: Record<string, unknown> = {}, on: 'safe' | 'volatile' = sourceId ? 'volatile' : 'safe') => {
      const at = path.lastIndexOf('/');
      const { id } = await vfs.create(ADMIN_ACCESS, 'file', path.slice(0, at), path.slice(at + 1), {
        attrs: { mimetype: 'image/jpeg', ...(sourceId ? { sourceId } : {}), ...attrs, size: body.length, sha256: createHash('sha256').update(body).digest('hex') },
      });
      const file = stored(on === 'safe' ? fileRoot : volatileRoot, id);
      const then = new Date(Date.now() - HOUR_MS);
      await Deno.mkdir(dirname(file), { recursive: true });
      await Deno.writeTextFile(file, body);
      await Deno.utime(file, then, then);
      return id;
    };

    try {
      await cmd.shouldSucceed('mkdir /album /copied');
      const source = await make('/album/boat.jpg', 'BOAT');
      await make('/album/boat.jpg/small.avif', 'SMALL', source);
      // A version as it is made: frozen on the safe tier, named from its file afterwards.
      await make('/album/boat.jpg/boat.raw', 'RAW BYTES');
      await vfs.update(ADMIN_ACCESS, '/album/boat.jpg/boat.raw', { attrs: { sourceId: source, frozen: true } });
      await make('/copied/boat.jpg', 'BOAT');
      await make('/copied/boat.jpg/boat.raw', 'RAW BYTES', source, { frozen: true });
      await make('/copied/boat.jpg/small.avif', 'SMALL', source);
      await make('/copied/beside.avif', 'BESIDE', source);
      const before = await get('/copied/boat.jpg/boat.raw');

      await t.step('a version copied by an earlier release reads as empty', async () => {
        assertEquals(await tiers('/copied/boat.jpg/boat.raw'), { safe: '', volatile: 'RAW BYTES' });
        assertEquals([await read('/copied/boat.jpg/boat.raw'), before.attrs.size], ['', 9]);
      });

      await t.step('a dry run says what it would do and changes nothing', async () => {
        assertEquals(await repair(), { checked: 5, moved: 3, bytes: 20, recorded: 0, failed: 0, complete: true });
        assertEquals(await tiers('/copied/boat.jpg/boat.raw'), { safe: '', volatile: 'RAW BYTES' });
        assertEquals((await get('/copied/boat.jpg/boat.raw')).props.tier, undefined);
      });

      await t.step('one that is being written is left for a later run', async () => {
        const { release } = await vfs.holdForWriting(ADMIN_ACCESS, '/copied/beside.avif');
        assertEquals(await repair(), { checked: 5, moved: 2, bytes: 14, recorded: 0, failed: 0, complete: false });
        await release();
      });

      await t.step('what nothing makes again is on the safe tier, and everything else as it was', async () => {
        assertEquals(await repair('--apply'), { checked: 5, moved: 3, bytes: 20, recorded: 0, failed: 0, complete: true });
        for (const [path, body] of [['/copied/boat.jpg/boat.raw', 'RAW BYTES'], ['/copied/boat.jpg/small.avif', 'SMALL'], ['/copied/beside.avif', 'BESIDE']]) {
          assertEquals([await tiers(path), await read(path), (await get(path)).props.tier], [{ safe: body, volatile: undefined }, body, 'safe'], path);
        }
        const { id, attrs, props } = await get('/copied/boat.jpg/boat.raw');
        assertEquals([id, attrs, props.modtime], [before.id, before.attrs, before.props.modtime]);
        assertEquals((await Deno.stat(stored(fileRoot, id))).mode! & 0o222, 0);
        assertEquals(await tiers('/album/boat.jpg/small.avif'), { safe: undefined, volatile: 'SMALL' });
        assertEquals(await tiers('/album/boat.jpg/boat.raw'), { safe: 'RAW BYTES', volatile: undefined });
        assertEquals((await get('/album/boat.jpg/boat.raw')).props.tier, undefined);
      });

      await t.step('a second run finds nothing', async () => {
        assertEquals(await repair('--apply'), { checked: 5, moved: 0, bytes: 0, recorded: 0, failed: 0, complete: true });
      });

      await t.step('one cut short after the bytes were copied is finished', async () => {
        const id = await make('/copied/again.raw', 'AGAIN', source, { frozen: true });
        await Deno.chmod(stored(fileRoot, id), 0o644);
        await Deno.writeTextFile(stored(fileRoot, id), 'AGAIN');
        assertEquals(await repair('--apply'), { checked: 6, moved: 0, bytes: 0, recorded: 1, failed: 0, complete: true });
        assertEquals([await tiers('/copied/again.raw'), (await get('/copied/again.raw')).props.tier], [{ safe: 'AGAIN', volatile: undefined }, 'safe']);
        assertEquals((await Deno.stat(stored(fileRoot, id))).mode! & 0o222, 0);

        await Deno.mkdir(join(volatileRoot, id.slice(-2)), { recursive: true });
        await Deno.writeTextFile(stored(volatileRoot, id), 'AGAIN');
        assertEquals((await repair('--apply')).recorded, 0);
        assertEquals(await tiers('/copied/again.raw'), { safe: 'AGAIN', volatile: undefined });
      });

      await t.step('a rendition moved away from its file is moved too, and one with another name below it is not', async () => {
        await make('/album/boat.jpg/large.avif', 'LARGE', source);
        await make('/album/boat.jpg/linked.avif', 'LINKED', source);
        await cmd.shouldSucceed('mv /album/boat.jpg/large.avif /copied/large.avif && ln /album/boat.jpg/linked.avif /album/linked.avif');
        assertEquals(await repair('--apply'), { checked: 8, moved: 1, bytes: 5, recorded: 0, failed: 0, complete: true });
        assertEquals(await tiers('/copied/large.avif'), { safe: 'LARGE', volatile: undefined });
        assertEquals(await tiers('/album/linked.avif'), { safe: undefined, volatile: 'LINKED' });
      });

      await t.step('a version whose mark an earlier release lifted is read where it is, and recorded there', async () => {
        const { checked } = await repair();
        const id = await make('/album/boat.jpg/lifted.raw', 'LIFTED', source, {}, 'safe');
        assertEquals([await read('/album/boat.jpg/lifted.raw'), await tiers('/album/boat.jpg/lifted.raw')], ['LIFTED', { safe: 'LIFTED', volatile: '' }]);
        // A rendition that is lost is not one.
        const lost = await make('/album/boat.jpg/lost.avif', 'LOST', source);
        await Deno.remove(stored(volatileRoot, lost));
        await Deno.mkdir(dirname(stored(fileRoot, lost)), { recursive: true });
        await Deno.writeTextFile(stored(fileRoot, lost), '');

        assertEquals(await repair(), { checked: checked + 2, moved: 0, bytes: 0, recorded: 1, failed: 0, complete: true });
        assertEquals((await get('/album/boat.jpg/lifted.raw')).props.tier, undefined);
        assertEquals(await repair('--apply'), { checked: checked + 2, moved: 0, bytes: 0, recorded: 1, failed: 0, complete: true });
        assertEquals([await read('/album/boat.jpg/lifted.raw'), await tiers('/album/boat.jpg/lifted.raw')], ['LIFTED', { safe: 'LIFTED', volatile: undefined }]);
        assertEquals((await Deno.stat(stored(fileRoot, id))).mode! & 0o200, 0o200);
        await cmd.shouldSucceed('rm /album/boat.jpg/lifted.raw /album/boat.jpg/lost.avif');
      });

      await t.step('one written just now is left for later', async () => {
        const id = await make('/copied/new.avif', 'NEW', source);
        await Deno.utime(stored(volatileRoot, id), new Date(), new Date());
        const { moved, complete } = await repair('--apply');
        assertEquals([moved, complete, await tiers('/copied/new.avif')], [0, false, { safe: undefined, volatile: 'NEW' }]);
        await cmd.shouldSucceed('rm /copied/new.avif');
      });

      await t.step('one whose bytes are nowhere, or are not its own, is reported and left as it was', async () => {
        const gone = await make('/copied/gone.raw', 'GONE', source, { frozen: true });
        await Deno.remove(stored(volatileRoot, gone));
        const other = await make('/copied/other.raw', 'OTHER', source, { frozen: true });
        await Deno.writeTextFile(stored(volatileRoot, other), 'WRONG');
        const result = await cmd.shouldFail('tier-repair --apply');
        assertMatch(result.error ?? '', /\/copied\/gone\.raw: its bytes are on neither tier/);
        assertMatch(result.error ?? '', /\/copied\/other\.raw: .*hash/);
        assertEquals([await tiers('/copied/gone.raw'), await tiers('/copied/other.raw')], [{ safe: '', volatile: undefined }, { safe: '', volatile: 'WRONG' }]);
        for (const name of ['gone', 'other']) assertEquals((await get(`/copied/${name}.raw`)).props.tier, undefined);
        await cmd.shouldSucceed('rm /copied/gone.raw /copied/other.raw');

        const long = await make('/copied/long.raw', 'LONG', source, { frozen: true });
        await Deno.writeTextFile(stored(volatileRoot, long), 'LONGER');
        assertMatch((await cmd.shouldFail('tier-repair')).error ?? '', /long\.raw: its node says 4 bytes, the safe tier has 0 and the volatile tier 6/);
        await cmd.shouldSucceed('rm /copied/long.raw');

        // Bytes the node does not tell of: `file-sync` recorded the empty file on the safe tier.
        const synced = await make('/copied/synced.raw', 'SYNCED', source, { frozen: true });
        await cmd.shouldSucceed('file-sync /copied/synced.raw');
        assertEquals((await get('/copied/synced.raw')).attrs.size, 0);
        assertMatch((await cmd.shouldFail('tier-repair --apply')).error ?? '', /synced\.raw: the volatile tier has 6 bytes/);
        assertEquals([await Deno.readTextFile(stored(volatileRoot, synced)), (await get('/copied/synced.raw')).props.tier], ['SYNCED', undefined]);
        await cmd.shouldSucceed('rm /copied/synced.raw');
      });

      await t.step('where both tiers have bytes, the ones the node has the hash of are kept', async () => {
        const id = await make('/copied/both.raw', 'BOTH', source, { frozen: true });
        await Deno.chmod(stored(fileRoot, id), 0o644);
        await Deno.writeTextFile(stored(fileRoot, id), '\0\0\0\0');
        assertEquals((await repair('--apply')).moved, 1);
        assertEquals([await read('/copied/both.raw'), await tiers('/copied/both.raw')], ['BOTH', { safe: 'BOTH', volatile: undefined }]);
      });

      await t.step('one recorded on the safe tier whose copy there was lost is copied again, and other bytes are reported', async () => {
        const { id } = await get('/copied/both.raw');
        await Deno.chmod(stored(fileRoot, id), 0o644);
        await Deno.writeTextFile(stored(fileRoot, id), '');
        await Deno.mkdir(join(volatileRoot, id.slice(-2)), { recursive: true });
        await Deno.writeTextFile(stored(volatileRoot, id), 'BOTH');
        assertEquals([(await repair()).moved, (await repair('--apply')).moved], [1, 1]);
        assertEquals([await read('/copied/both.raw'), await tiers('/copied/both.raw')], ['BOTH', { safe: 'BOTH', volatile: undefined }]);

        await Deno.chmod(stored(fileRoot, id), 0o644);
        await Deno.writeTextFile(stored(fileRoot, id), '');
        await Deno.mkdir(join(volatileRoot, id.slice(-2)), { recursive: true });
        await Deno.writeTextFile(stored(volatileRoot, id), 'OTHER');
        await cmd.shouldFail('tier-repair');
        assertEquals(await tiers('/copied/both.raw'), { safe: '', volatile: 'OTHER' });
        await cmd.shouldSucceed('rm /copied/both.raw');
      });

      await t.step('two tiers whose folders are one keep the file', async () => {
        const id = await make('/copied/one.avif', 'ONE', source);
        await Deno.mkdir(join(fileRoot, id.slice(-2)), { recursive: true });
        await Deno.link(stored(volatileRoot, id), stored(fileRoot, id));
        assertEquals((await repair('--apply')).recorded, 1);
        assertEquals([await read('/copied/one.avif'), await tiers('/copied/one.avif')], ['ONE', { safe: 'ONE', volatile: 'ONE' }]);
      });

      await t.step('only administrators run it', async () => {
        await cmd.shouldSucceed('user-create anna');
        await cmd.shouldSucceed('user-passwd anna --new-password secret1');
        const anna = await testCtx.server.createShellClient({ username: 'anna', password: 'secret1' });
        try {
          await testCommands(anna).shouldFail('tier-repair');
        } finally {
          anna.close();
        }
      });
    } finally {
      client.close();
      await testCtx.teardown();
      for (const root of [fileRoot, volatileRoot]) await Deno.remove(root, { recursive: true });
    }
  });
}
