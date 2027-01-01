/**
 * The names a node may be given: none that is empty, `.` or `..` or holds a `/`, whichever call
 * gives it, and a node that has one already can still be renamed and removed.
 */

import { assertEquals, assertInstanceOf, assertRejects } from '@std/assert';
import { ADMIN_ACCESS } from '../../lib/access/mod.ts';
import { createTestVfs } from '../../testing/test-vfs.ts';
import { NodeInvalidOperationError } from '../mod.ts';
import { mkdir, mkfile, readFile } from './helpers.ts';

const NOT_NAMES = ['', '.', '..', '/', 'a/b', '../src/b', 'b/'];

Deno.test('VFS entry names', async (t) => {
  const ctx = await createTestVfs();
  const { vfs, store } = ctx;
  const other = await createTestVfs();

  try {
    await mkdir(vfs, ADMIN_ACCESS, '/', 'src');
    await mkdir(vfs, ADMIN_ACCESS, '/', 'dst');
    await mkdir(vfs, ADMIN_ACCESS, '/', 'mnt');
    await vfs.mount(ADMIN_ACCESS, '/mnt', other.vfs);
    await mkfile(vfs, ADMIN_ACCESS, '/src', 'a', 'data');
    const src = (await vfs.get(ADMIN_ACCESS, '/src')).id;
    const dst = (await vfs.get(ADMIN_ACCESS, '/dst')).id;
    const records = async () => (await vfs.audit(ADMIN_ACCESS, {})).length;

    const calls: [string, (name: string) => Promise<unknown>][] = [
      ['create', (name) => vfs.create(ADMIN_ACCESS, 'directory', '/dst', name)],
      ['create on a mount', (name) => vfs.create(ADMIN_ACCESS, 'directory', '/mnt', name)],
      ['ensure', (name) => vfs.ensure(ADMIN_ACCESS, 'directory', '/dst', name)],
      ['createTree', (name) => vfs.createTree(ADMIN_ACCESS, '/dst', [{ type: 'directory', name }])],
      ['createTree below', (name) => vfs.createTree(ADMIN_ACCESS, '/dst', [{ type: 'directory', name: 'top', children: [{ type: 'directory', name }] }])],
      ['link', (name) => vfs.link(ADMIN_ACCESS, '/src/a', '/dst', name)],
      ['copy', (name) => vfs.copy(ADMIN_ACCESS, '/src/a', '/dst', name, { overwrite: true })],
      ['rename', (name) => vfs.rename(ADMIN_ACCESS, '/src', 'a', '/dst', name)],
      ['rename to a mount', (name) => vfs.rename(ADMIN_ACCESS, '/src', 'a', '/mnt', name)],
    ];

    for (const [call, give] of calls) {
      await t.step(`${call} refuses what is no name, and writes nothing`, async () => {
        const before = await records();
        for (const name of NOT_NAMES) await assertRejects(() => give(name), NodeInvalidOperationError, 'not a name');

        assertEquals(await vfs.children(ADMIN_ACCESS, '/dst'), []);
        assertEquals(await vfs.children(ADMIN_ACCESS, '/mnt'), []);
        assertEquals(await readFile(vfs, ADMIN_ACCESS, '/src/a'), 'data');
        assertEquals(await records(), before);
      });
    }

    await t.step('renameMany refuses it for that move alone', async () => {
      await mkfile(vfs, ADMIN_ACCESS, '/src', 'b', 'other');
      const fromParent = await vfs.resolveEntry(ADMIN_ACCESS, '/src');
      const toParent = await vfs.resolveEntry(ADMIN_ACCESS, '/dst');
      const [refused, moved] = await vfs.renameMany(ADMIN_ACCESS, [
        { fromParent, fromName: 'a', toParent, toName: '../src/c' },
        { fromParent, fromName: 'b', toParent, toName: 'b' },
      ]);

      assertEquals(refused.status, 'rejected');
      assertInstanceOf((refused as PromiseRejectedResult).reason, NodeInvalidOperationError);
      assertEquals(moved.status, 'fulfilled');
      assertEquals((await vfs.children(ADMIN_ACCESS, '/dst')).map((child) => child.name), ['b']);
      await vfs.unlink(ADMIN_ACCESS, '/dst/b', '/dst');
    });

    await t.step('a name with dots or spaces is a name', async () => {
      for (const name of ['...', '.hidden', 'a..b', ' ']) {
        await mkdir(vfs, ADMIN_ACCESS, '/dst', name);
        await vfs.unlink(ADMIN_ACCESS, `/dst/${name}`, '/dst');
      }
    });

    await t.step('a name that is no string is refused', async () => {
      const name = ['../src/b'] as unknown as string;
      await assertRejects(() => vfs.rename(ADMIN_ACCESS, '/src', 'a', '/dst', name), NodeInvalidOperationError);
    });

    await t.step('a node that has such a name is not moved to a mount or copied, nor is what its path leads to', async () => {
      await mkdir(vfs, ADMIN_ACCESS, '/src', 'b');
      await mkfile(vfs, ADMIN_ACCESS, '/src/b', 'kept', 'kept');
      await store.moveChild(0, src, 'a', dst, '../src/b');

      await assertRejects(() => vfs.rename(ADMIN_ACCESS, '/dst', '../src/b', '/mnt', 'c'), NodeInvalidOperationError, "in '/dst'");
      await assertRejects(() => vfs.rename(ADMIN_ACCESS, '/', 'dst', '/mnt', 'c'), NodeInvalidOperationError, "in '/dst'");
      await assertRejects(() => vfs.copy(ADMIN_ACCESS, '/dst', '/src', 'c', { recursive: true }), NodeInvalidOperationError, "in '/dst'");

      assertEquals(await vfs.children(ADMIN_ACCESS, '/mnt'), []);
      assertEquals(await readFile(vfs, ADMIN_ACCESS, '/src/b/kept'), 'kept');
      await store.moveChild(0, dst, '../src/b', src, 'a');
      await vfs.unlink(ADMIN_ACCESS, '/src/b', '/src', { recursive: true });
    });

    await t.step('a node that has such a name is renamed away', async () => {
      const { id } = await vfs.get(ADMIN_ACCESS, '/src/a');
      await store.moveChild(0, src, 'a', dst, '../src/b');
      await vfs.rename(ADMIN_ACCESS, '/dst', '../src/b', '/dst', 'c');

      assertEquals((await vfs.get(ADMIN_ACCESS, '/dst/c')).id, id);
    });

    await t.step('a node that has such a name is removed, by its id and with its folder', async () => {
      const { id } = await vfs.get(ADMIN_ACCESS, '/dst/c');
      await store.moveChild(0, dst, 'c', dst, 'x/y');
      const parent = await vfs.resolveEntry(ADMIN_ACCESS, '/dst');
      await vfs.unlink(ADMIN_ACCESS, { ...parent, id, vfsAbsPath: '/dst/x/y', absPath: '/dst/x/y' }, parent);
      assertEquals(await store.exists(id), false);

      const inside = await mkfile(vfs, ADMIN_ACCESS, '/dst', 'd', 'data');
      await store.moveChild(0, dst, 'd', dst, '..');
      await vfs.unlink(ADMIN_ACCESS, '/dst', '/', { recursive: true });
      assertEquals(await store.exists(dst), false);
      assertEquals(await store.exists(inside.id), false);
    });
  } finally {
    await vfs.unmount(ADMIN_ACCESS, '/mnt').catch(() => {});
    await ctx.dispose();
    await other.dispose();
  }
});
