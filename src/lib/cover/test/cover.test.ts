import { assertEquals } from '@std/assert';
import { ADMIN_ACCESS } from '../../access/mod.ts';
import type { Access } from '../../access/types.ts';
import { createTestVfs } from '../../../testing/test-vfs.ts';
import { mkdir, mkdirp, mkfile } from '../../../vfs/test/helpers.ts';
import { COVER_LINK_NAME, coverPaths, setCover } from '../mod.ts';

/** Someone who owns none of it and is in none of its groups. */
const VISITOR: Access = { uid: 4711, gid: 4711, gids: [4711] };

Deno.test('coverPaths', async (t) => {
  const ctx = await createTestVfs({ rootMount: true });
  const { vfs } = ctx;

  try {
    await mkdirp(vfs, ADMIN_ACCESS, '/things');
    await mkdirp(vfs, ADMIN_ACCESS, '/pictures');
    await mkfile(vfs, ADMIN_ACCESS, '/pictures', 'shown.jpg', 'a');
    await mkfile(vfs, ADMIN_ACCESS, '/pictures', 'kept.jpg', 'b', 0o600);
    for (const name of ['linked', 'inside', 'own', 'kept', 'none']) await mkdir(vfs, ADMIN_ACCESS, '/things', name);

    await setCover(vfs, ADMIN_ACCESS, '/things/linked', '/pictures/shown.jpg');
    await setCover(vfs, ADMIN_ACCESS, '/things/inside', '../../pictures/shown.jpg');
    await mkfile(vfs, ADMIN_ACCESS, '/things/own', COVER_LINK_NAME, 'c');
    // What a link to a hidden picture has: the picture's own access.
    await vfs.create(ADMIN_ACCESS, 'softlink', '/things/kept', COVER_LINK_NAME, { props: { mode: 0o600, softlink: '/pictures/kept.jpg' } });

    const things = (await vfs.children(ADMIN_ACCESS, '/things', { childLinks: true })).map(({ name, node, children }) => ({
      path: `/things/${name}`,
      id: node.id,
      children,
    }));
    const covers = {
      '/things/linked': '/pictures/shown.jpg',
      '/things/inside': '/pictures/shown.jpg',
      '/things/own': `/things/own/${COVER_LINK_NAME}`,
      '/things/kept': '/pictures/kept.jpg',
    };

    await t.step("a link's target from the owner, or the child itself when it is the picture", async () => {
      assertEquals(await coverPaths(vfs, ADMIN_ACCESS, things), new Map(Object.entries(covers)));
    });

    await t.step('reads the children of owners that come without them', async () => {
      const bare = things.map(({ path, id }) => ({ path, id }));
      assertEquals(await coverPaths(vfs, ADMIN_ACCESS, bare), new Map(Object.entries(covers)));
      assertEquals(await coverPaths(vfs, ADMIN_ACCESS, [things[0], ...bare.slice(1)]), await coverPaths(vfs, ADMIN_ACCESS, things));
    });

    await t.step('leaves out a cover the caller may not read', async () => {
      const { '/things/kept': _kept, ...shown } = covers;
      assertEquals(await coverPaths(vfs, VISITOR, things), new Map(Object.entries(shown)));
    });

    await t.step('answers nothing for no owners', async () => {
      assertEquals(await coverPaths(vfs, ADMIN_ACCESS, []), new Map());
    });
  } finally {
    await ctx.dispose();
  }
});
