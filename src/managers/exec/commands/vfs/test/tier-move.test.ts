/**
 * `tier-move`: files, and with `-r` those below a path, are moved to the tier asked for. What is being
 * written, shared or a comment is named and left, and a dry run, or a target without room, moves nothing.
 */

import { assertEquals, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';
import type { TierMoved } from '../../../../../lib/api/mod.ts';
import { ADMIN_ACCESS } from '../../../../../lib/access/mod.ts';
import { createTestContext } from '../../../../../testing/mod.ts';

const enc = new TextEncoder();

/** With the store at the root, and mounted there as in a running EiN. */
for (const rootMount of [false, true]) {
  Deno.test({ name: `tier-move${rootMount ? ' in a mount' : ''}`, sanitizeResources: false, sanitizeOps: false }, async (t) => {
    const fileRoot = await Deno.makeTempDir({ prefix: 'ein-disk-' });
    const volatileRoot = await Deno.makeTempDir({ prefix: 'ein-volatile-' });
    const testCtx = createTestContext({ fileRoot, volatileRoot, rootMount });
    const { vfs } = await testCtx.setup();
    const client = await testCtx.server.createShellClient();
    const make = async (path: string, text: string, tier?: 'db', mimetype = 'text/plain') => {
      const at = path.lastIndexOf('/');
      await vfs.create(ADMIN_ACCESS, 'file', path.slice(0, at) || '/', path.slice(at + 1), { props: { tier }, attrs: { mimetype, size: 0 } });
      await vfs.replace(ADMIN_ACCESS, path, enc.encode(text));
    };
    const tierOf = async (path: string) => (await vfs.get(ADMIN_ACCESS, path)).props.tier;
    const none = { files: 0, moved: 0, bytes: 0, recorded: 0, there: 0, left: 0, failed: 0, complete: true };

    try {
      await vfs.create(ADMIN_ACCESS, 'directory', '/', 'tiers');
      await vfs.create(ADMIN_ACCESS, 'directory', '/tiers', 'comments');
      await make('/tiers/one.txt', 'one');
      await make('/tiers/two.txt', 'four');
      await make('/tiers/there.txt', 'there', 'db');

      await t.step('a dry run moves nothing', async () => {
        assertEquals(await client.execJson<TierMoved>('tier-move --to db -n -r /tiers'), { to: 'db', ...none, files: 3, moved: 2, bytes: 7, there: 1 });
        assertEquals(await tierOf('/tiers/one.txt'), undefined);
      });

      await t.step('a folder is refused without -r, and the other paths are moved', async () => {
        const { success, error } = await client.exec('tier-move --to db /tiers/one.txt /tiers');
        assertEquals([success, await tierOf('/tiers/one.txt'), await tierOf('/tiers/two.txt')], [false, 'db', undefined]);
        assertStringIncludes(`${error}`, '-r moves the files in it');
      });

      await t.step('the files below a folder are moved, a relative path too', async () => {
        const moved = await client.execJson<TierMoved>('cd /tiers && tier-move --to db -r .');
        assertEquals([moved, await tierOf('/tiers/two.txt')], [{ to: 'db', ...none, files: 3, moved: 1, bytes: 4, there: 2 }, 'db']);
        assertEquals(`${(await client.exec('cat /tiers/two.txt')).data}`.trim(), 'four');
      });

      await t.step('what is shared, or a comment, is named and left', async () => {
        await make('/tiers/shared.txt', 'shared');
        const { id } = await vfs.get(ADMIN_ACCESS, '/tiers/shared.txt');
        await Deno.link(join(fileRoot, id.slice(-2), id), join(fileRoot, 'album'));
        await make('/tiers/comments/1.md', 'nice', 'db', 'text/markdown');
        const shared = await client.exec('tier-move --to volatile /tiers/shared.txt');
        assertEquals([shared.success, await tierOf('/tiers/shared.txt')], [false, undefined]);
        assertStringIncludes(`${shared.error}`, 'left where it is: its bytes have 1 other name');
        const comment = await client.exec('tier-move --to safe /tiers/comments/1.md');
        assertEquals([comment.success, await tierOf('/tiers/comments/1.md')], [false, 'db']);
        await make('/tiers/comments/mine.md', 'a document', undefined, 'text/markdown');
        assertStringIncludes(`${(await client.exec('tier-move --to db /tiers/comments/mine.md')).error}`, 'would be taken for a comment');
        await make('/tiers/note.md', 'a note', 'db', 'text/markdown');
        // By the name core up to 0.3.23 had for the tier too
        assertEquals([(await client.exec('tier-move --to disk /tiers/note.md')).success, await tierOf('/tiers/note.md')], [true, 'safe']);
        assertEquals((await client.execJson<TierMoved>('tier-move --to volatile --shared /tiers/shared.txt')).moved, 1);
      });

      await t.step('a missing path, tier or file is an error', async () => {
        for (const args of ['--to tape /tiers/one.txt', '/tiers/one.txt', '--to db', '--to db /tiers/none.txt']) {
          assertEquals((await client.exec(`tier-move ${args}`)).success, false, args);
        }
      });
    } finally {
      await testCtx.teardown();
      await Deno.remove(fileRoot, { recursive: true });
      await Deno.remove(volatileRoot, { recursive: true });
    }
  });
}
