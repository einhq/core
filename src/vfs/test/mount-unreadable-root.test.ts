/**
 * A mount whose root cannot be read is listed as its mount point, with no children, and keeps
 * nothing else of the folder it is in from being listed.
 */

import { assertEquals, assertRejects } from '@std/assert';
import type { Access } from '../../lib/access/mod.ts';
import { ADMIN_ACCESS } from '../../lib/access/mod.ts';
import { FilesystemStore } from '../../stores/filesystem/index.ts';
import { createTestVfs } from '../../testing/test-vfs.ts';
import { NodeNotFoundError } from '../errors.ts';
import { LocalNodeVFS } from '../mod.ts';
import { mkdir } from './helpers.ts';

// Neither the owner nor in the group of the files the test writes: only the other bits apply.
const OTHER: Access = { uid: 6100, gid: 6100, gids: [6100] };

Deno.test('a mount whose root cannot be read is listed as its mount point', async (t) => {
  const ctx = await createTestVfs();
  const { vfs } = ctx;
  const disk = await Deno.makeTempDir({ prefix: 'mount-unreadable-' });

  try {
    await Deno.mkdir(`${disk}/inside`);
    await mkdir(vfs, ADMIN_ACCESS, '/', 'holder', 0o755);
    await mkdir(vfs, ADMIN_ACCESS, '/', 'other', 0o755);
    await mkdir(vfs, ADMIN_ACCESS, '/other', 'sub', 0o755);
    await mkdir(vfs, ADMIN_ACCESS, '/holder', 'album', 0o755);
    const point = await mkdir(vfs, ADMIN_ACCESS, '/holder', 'disk', 0o755);
    await mkdir(vfs, ADMIN_ACCESS, '/holder/disk', 'beneath', 0o755);
    await mkdir(vfs, ADMIN_ACCESS, '/holder', 'video', 0o755);
    await vfs.mount(ADMIN_ACCESS, '/holder/disk', new LocalNodeVFS(new FilesystemStore({ rootPath: disk }), ctx.routerManager, {}));

    const listed = async (access: Access) => (await vfs.children(access, '/holder')).map(({ name, node, childCount }) => [name, node.id === point.id, childCount]);
    const asPoint = [['album', false, 0], ['disk', true, 0], ['video', false, 0]];

    await t.step('closed to the caller', async () => {
      await Deno.chmod(disk, 0o700);
      assertEquals(await listed(OTHER), asPoint);
      assertEquals(await listed(ADMIN_ACCESS), [['album', false, 0], ['disk', false, 1], ['video', false, 0]]);
    });

    await t.step('a root that is read, and what is in it is not, is listed as itself', async () => {
      const count = FilesystemStore.prototype.countChildren;
      FilesystemStore.prototype.countChildren = () => Promise.reject(new Error('permission denied'));
      try {
        assertEquals(await listed(ADMIN_ACCESS), [['album', false, 0], ['disk', false, 0], ['video', false, 0]]);
      } finally {
        FilesystemStore.prototype.countChildren = count;
      }
    });

    await Deno.remove(disk, { recursive: true });

    await t.step('gone', async () => {
      assertEquals(await listed(ADMIN_ACCESS), asPoint);
      await assertRejects(() => vfs.children(ADMIN_ACCESS, '/holder/disk'), NodeNotFoundError);
    });

    await t.step('gone, among many folders', async () => {
      const listings = await vfs.childrenMany(ADMIN_ACCESS, ['/holder', '/other', '/holder/disk']);
      assertEquals(
        listings.map((each) => each.status === 'fulfilled' ? each.value.map(({ name, childCount }) => [name, childCount]) : each.status),
        [[['album', 0], ['disk', 0], ['video', 0]], [['sub', 0]], 'rejected'],
      );
    });

    await t.step('gone, a page at a time', async () => {
      const page = await vfs.children(ADMIN_ACCESS, '/holder', { page: { limit: 2 } });
      assertEquals(page.map(({ name }) => name), ['album', 'disk']);
    });

    await t.step('without what the mount point holds beneath the mount', async () => {
      const listing = await vfs.children(ADMIN_ACCESS, '/holder', { childLinks: true });
      assertEquals(listing.map(({ name, children }) => [name, children]), [['album', []], ['disk', []], ['video', []]]);
    });
  } finally {
    await ctx.dispose();
    await Deno.remove(disk, { recursive: true }).catch(() => {});
  }
});
