/**
 * The recursive access walk on its own: a subtree wider than one write batch is written whole, a
 * directory the caller cannot list is reported with its subtree left alone, an interrupted walk
 * writes nothing more — the root included — many roots are one walk, and a root in a wide
 * directory reads nothing of its siblings.
 */

import { assertEquals, assertRejects } from '@std/assert';
import type { Access } from '../../../../../../lib/access/mod.ts';
import { ADMIN_ACCESS } from '../../../../../../lib/access/mod.ts';
import { MODE_HIDDEN } from '../../../../../../lib/mode/mod.ts';
import { createTestVfs } from '../../../../../../testing/test-vfs.ts';
import { NodeAccessDeniedError } from '../../../../../../vfs/mod.ts';
import { applySubtree, applySubtrees } from '../walk.ts';

const OWNER: Access = { uid: 5000, gid: 4000, gids: [4000] };

/** Wider than the VFS's write batch (128), so the walk spans several transactions. */
const WIDE = 300;

Deno.test('recursive access walk', async (t) => {
  const ctx = await createTestVfs();
  const { vfs } = ctx;

  const mode = async (path: string) => (await vfs.get(ADMIN_ACCESS, path)).props.mode & 0o777;

  try {
    await vfs.create(ADMIN_ACCESS, 'directory', '/', 'album', { props: { mode: 0o755 } });
    for (let i = 0; i < WIDE; i++) {
      await vfs.createTree(ADMIN_ACCESS, '/album', [{
        type: 'directory',
        name: `p${i}`,
        props: { mode: 0o755 },
        children: [{ type: 'directory', name: 'faces', props: { mode: 0o755 } }],
      }]);
    }

    await t.step('a subtree wider than one batch is written whole', async () => {
      const result = await applySubtree(vfs, ADMIN_ACCESS, '/album', { props: { mode: 0o750 } }, { recursive: true });

      assertEquals(result.updated, 2 * WIDE + 1);
      assertEquals(result.failed, 0);
      assertEquals(await mode('/album'), 0o750);
      assertEquals(await mode(`/album/p${WIDE - 1}/faces`), 0o750);
    });

    await t.step('an interrupted walk writes nothing more, the root included', async () => {
      const interrupt = new AbortController();
      const subscription = await vfs.subscribe(() => ADMIN_ACCESS, () => interrupt.abort(), { eventTypes: ['updated'] });

      try {
        const result = await applySubtree(vfs, ADMIN_ACCESS, '/album', { props: { mode: 0o700 } }, { recursive: true, signal: interrupt.signal });

        // The first batch landed; the rest were never reached, which is not a failure.
        assertEquals(result.updated, 128);
        assertEquals(result.failed, 0);
        assertEquals(await mode('/album'), 0o750);
      } finally {
        await subscription.unsubscribe();
      }
    });

    await t.step('a directory the caller cannot read is reported against its parent, its subtree left alone', async () => {
      await vfs.create(ADMIN_ACCESS, 'directory', '/', 'mine', { props: { mode: 0o777, uid: OWNER.uid, gid: OWNER.gid } });
      await vfs.create(ADMIN_ACCESS, 'directory', '/mine', 'open', { props: { mode: 0o777 } });
      await vfs.create(ADMIN_ACCESS, 'directory', '/mine', 'closed', { props: { mode: 0o700 } });
      await vfs.create(ADMIN_ACCESS, 'directory', '/mine/closed', 'inside', { props: { mode: 0o777 } });

      const result = await applySubtree(vfs, OWNER, '/mine', { props: { mode: 0o775 } }, { recursive: true });

      // /mine and open written; closed is not listed to the caller, so it is counted against /mine
      // without its name; inside never reached.
      assertEquals(result.updated, 2);
      assertEquals(result.failed, 1);
      assertEquals(result.failures.map((failure) => failure.path), ['/mine']);
      assertEquals(await mode('/mine/closed/inside'), 0o777);
    });

    await t.step("a node below the root someone else owns keeps its owner's bits and sticky bit", async () => {
      const EDITOR: Access = { uid: 5001, gid: 5001, gids: [5001] };
      const edit = [{ uid: EDITOR.uid, mode: 0o7 }];
      await vfs.create(ADMIN_ACCESS, 'directory', '/', 'lent', { props: { mode: 0o700, uid: OWNER.uid, gid: OWNER.gid, acl: edit } });
      await vfs.create(ADMIN_ACCESS, 'file', '/lent', 'theirs.jpg', { props: { mode: 0o600, uid: OWNER.uid, gid: OWNER.gid, acl: edit } });
      await vfs.create(ADMIN_ACCESS, 'directory', '/lent', 'drop', { props: { mode: 0o1700, uid: OWNER.uid, gid: OWNER.gid, acl: edit } });
      await vfs.create(EDITOR, 'file', '/lent', 'mine.jpg', { props: { mode: 0o600 } });

      // The root is what the editor named, and its owner's bits are not theirs to change.
      await assertRejects(() => applySubtree(vfs, EDITOR, '/lent', { props: { mode: 0o555 } }, { recursive: true }), NodeAccessDeniedError);
      assertEquals(await mode('/lent'), 0o700);
      // Below it, the group's and everyone's bits reach everything.
      assertEquals(await mode('/lent/theirs.jpg'), 0o655);
      assertEquals((await vfs.get(ADMIN_ACCESS, '/lent/drop')).props.mode, 0o1755);
      assertEquals(await mode('/lent/mine.jpg'), 0o555);

      const asOwnerHas = await applySubtree(vfs, EDITOR, '/lent', { props: { mode: 0o744 } }, { recursive: true });
      assertEquals(asOwnerHas.failed, 0);
      assertEquals(await mode('/lent'), 0o744);
    });

    await t.step("someone else's softlink in the caller's file stays open, and a closed one is opened when its target is theirs to read", async () => {
      const props = { uid: OWNER.uid, gid: OWNER.gid };
      const linkMode = async (name: string) => (await vfs.get(ADMIN_ACCESS, `/shot.jpg/${name}`, { readlink: true })).props;
      await vfs.create(ADMIN_ACCESS, 'directory', '/', 'camera', { props: { mode: 0o755 } });
      await vfs.create(ADMIN_ACCESS, 'directory', '/', 'secret', { props: { mode: 0o700 } });
      await vfs.create(ADMIN_ACCESS, 'file', '/', 'shot.jpg', { props: { ...props, mode: 0o750 } });
      const link = (name: string, softlink: string, mode: number, uid = 0) =>
        vfs.create(ADMIN_ACCESS, 'softlink', '/shot.jpg', name, { props: { uid, gid: 0, mode, softlink } });
      await link('open', '/camera', 0o777);
      await link('closed', '/camera', 0o700);
      await link('secret', '/secret', 0o700);
      await link('own', '/camera', 0o777, OWNER.uid);

      const alone = await applySubtree(vfs, OWNER, '/shot.jpg', { props: { mode: 0o700 } }, { recursive: true });
      assertEquals([alone.updated, alone.failed], [4, 1]);
      assertEquals([(await linkMode('open')).mode, (await linkMode('open')).uid], [0o777, 0]);
      assertEquals([(await linkMode('closed')).mode, (await linkMode('closed')).uid], [0o777, 0]);
      assertEquals((await linkMode('secret')).mode, 0o700);
      assertEquals((await linkMode('own')).mode, 0o700);
      assertEquals(await mode('/shot.jpg'), 0o700);

      // Shared again, and by an administrator: nothing in the photo is left behind.
      const shared = await applySubtree(vfs, OWNER, '/shot.jpg', { props: { mode: 0o750, gid: 4000 } }, { recursive: true });
      assertEquals([shared.updated, shared.failed], [4, 1]);
      assertEquals([(await linkMode('closed')).mode, (await linkMode('closed')).gid], [0o777, 4000]);

      // Opening a link gives it nothing else: the caller may not give things to others.
      await vfs.updateEach(ADMIN_ACCESS, [{ ref: '/shot.jpg/closed', readlink: true, props: { mode: 0o700 } }]);
      await applySubtree(vfs, OWNER, '/shot.jpg', { props: { mode: 0o750, gid: 4000, acl: [{ gid: 4000, mode: 0o7 }] } }, { recursive: true });
      assertEquals([(await linkMode('closed')).mode, (await linkMode('closed')).acl ?? []], [0o777, []]);
      await applySubtree(vfs, ADMIN_ACCESS, '/shot.jpg', { props: { mode: 0o700 } }, { recursive: true });
      assertEquals((await linkMode('open')).mode, 0o777);
    });

    await t.step('a hidden link the caller does not see is not counted, whoever owns the folder and whatever changes', async () => {
      const editor: Access = { uid: 5001, gid: 4000, gids: [4000] };
      await vfs.create(ADMIN_ACCESS, 'directory', '/', 'stacked', { props: { uid: OWNER.uid, gid: OWNER.gid, mode: 0o770 } });
      await vfs.create(ADMIN_ACCESS, 'softlink', '/stacked', 'veiled', { props: { uid: 5002, gid: 5002, mode: MODE_HIDDEN | 0o700, softlink: '/elsewhere' } });
      // An administrator who does not have hidden nodes shown is told no more than others.
      const admin: Access = { uid: 0, gid: 0, gids: [0], admin: true };
      const veiled = async () => (await vfs.get(ADMIN_ACCESS, '/stacked/veiled', { readlink: true })).props;
      const before = await veiled();

      for (
        const [access, change] of [[OWNER, { props: { mode: 0o770 } }], [OWNER, { acl: () => [] }], [editor, { props: { mode: 0o770 } }], [admin, { acl: () => [] }]] as const
      ) {
        const result = await applySubtree(vfs, access, '/stacked', change, { recursive: true });
        assertEquals([result.updated, result.pinned, result.failed, result.failures], [1, 0, 0, []]);
      }

      // Anything else they may not read is, a hidden folder included.
      await vfs.create(ADMIN_ACCESS, 'softlink', '/stacked', 'shut', { props: { uid: 5002, gid: 5002, mode: 0o700, softlink: '/elsewhere' } });
      await vfs.create(ADMIN_ACCESS, 'directory', '/stacked', 'veiled-folder', { props: { uid: 5002, gid: 5002, mode: MODE_HIDDEN | 0o700 } });
      const result = await applySubtree(vfs, OWNER, '/stacked', { props: { mode: 0o770 } }, { recursive: true });
      assertEquals([result.updated, result.failed], [1, 2]);
      assertEquals(result.failures, [{ path: '/stacked', message: '2 children the caller may not read left unchanged' }]);
      assertEquals(await veiled(), before);
    });

    await t.step('many roots are one walk: each counted to its own root, and one that fails fails alone', async () => {
      await vfs.create(ADMIN_ACCESS, 'directory', '/', 'roots', { props: { mode: 0o777 } });
      for (const name of ['a.jpg', 'b.jpg']) {
        await vfs.createTree(OWNER, '/roots', [{ type: 'file', name, props: { mode: 0o700 }, children: [{ type: 'directory', name: 'thumbnails', props: { mode: 0o700 } }] }]);
      }
      await vfs.create(ADMIN_ACCESS, 'file', '/roots', 'theirs.jpg', { props: { mode: 0o644 } });
      await vfs.create(OWNER, 'softlink', '/roots', 'to-a', { props: { mode: 0o777, softlink: '/roots/a.jpg' } });
      let listings = 0;
      const childrenMany = vfs.childrenMany.bind(vfs);
      vfs.childrenMany = (...args) => {
        listings++;
        return childrenMany(...args);
      };

      try {
        const results = await applySubtrees(vfs, OWNER, ['/roots/a.jpg', '/roots/b.jpg', '/roots/theirs.jpg', '/roots/gone.jpg', '/roots/to-a'], {
          props: { mode: 0o750 },
        }, { recursive: true });

        assertEquals(results.slice(0, 2).map((result) => result.status === 'fulfilled' && result.value.updated), [2, 2]);
        assertEquals(results[2].status, 'rejected');
        assertEquals(results[3].status, 'rejected');
        // A softlink root is followed, as `vfs.get` follows it, to a node the walk already writes.
        assertEquals(results[4].status === 'fulfilled' && results[4].value.updated, 1);
        assertEquals([await mode('/roots/a.jpg/thumbnails'), await mode('/roots/b.jpg'), await mode('/roots/theirs.jpg')], [0o750, 0o750, 0o644]);
        // The roots' directory once, then the children of every root in one listing; the empty
        // thumbnails directories have nothing to list.
        assertEquals(listings, 2);
      } finally {
        vfs.childrenMany = childrenMany;
      }
    });

    await t.step('roots in a wide directory are resolved by path, and their directory is listed only when they are a good share of it', async () => {
      await vfs.create(ADMIN_ACCESS, 'directory', '/', 'wide', { props: { mode: 0o755 } });
      for (let i = 0; i < 100; i++) await vfs.create(ADMIN_ACCESS, 'file', '/wide', `f${i}.jpg`, { props: { mode: 0o644 } });
      let rows = 0;
      const childrenMany = vfs.childrenMany.bind(vfs);
      vfs.childrenMany = (async (...args: Parameters<typeof childrenMany>) => {
        const listings = await childrenMany(...args);
        for (const listing of listings) if (listing.status === 'fulfilled') rows += listing.value.length;
        return listings;
      }) as typeof vfs.childrenMany;
      const files = (count: number) => Array.from({ length: count }, (_, i) => `/wide/f${i}.jpg`);

      try {
        const one = await applySubtree(vfs, ADMIN_ACCESS, '/wide/f7.jpg', { props: { mode: 0o640 } }, { recursive: true });
        assertEquals([one.updated, rows], [1, 0]);

        // Six of a hundred: a path walk each beats reading all hundred.
        const few = await applySubtrees(vfs, ADMIN_ACCESS, files(6), { props: { mode: 0o640 } }, { recursive: true });
        assertEquals([few.filter((result) => result.status === 'fulfilled').length, rows], [6, 0]);

        const many = await applySubtrees(vfs, ADMIN_ACCESS, files(8), { props: { mode: 0o600 } }, { recursive: true });
        assertEquals([many.filter((result) => result.status === 'fulfilled').length, rows], [8, 100]);
        assertEquals([await mode('/wide/f7.jpg'), await mode('/wide/f8.jpg')], [0o600, 0o644]);
      } finally {
        vfs.childrenMany = childrenMany;
      }
    });
  } finally {
    await ctx.dispose();
  }
});
