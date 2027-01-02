/**
 * A move between two stores removes its source only once the disk itself has the copy: the content and the
 * names. A disk that does not take it leaves the source where it was.
 */

import { assertEquals, assertRejects } from '@std/assert';
import { dirname } from '@std/path';
import { type Access, ADMIN_ACCESS } from '../../lib/access/mod.ts';
import { RouterManager } from '../../managers/router/mod.ts';
import { DiskFileRegistry } from '../../registries/file/mod.ts';
import { FilesystemStore } from '../../stores/filesystem/index.ts';
import { createMemoryTestVfs } from '../../testing/memory-vfs.ts';
import { inodeOf, type Synced, synced } from '../../testing/synced.ts';
import { LocalNodeVFS } from '../mod.ts';
import { mkdir, mkdirp, mkfile, readFile } from './helpers.ts';

Deno.test('a move between stores has the disk take the copy before the source goes', async (t) => {
  const root = await Deno.makeTempDir({ prefix: 'ein-move-' });
  const folder = `${root}/mounted`;
  await Deno.mkdir(folder);
  const routerManager = new RouterManager();
  await routerManager.init();
  routerManager.release();
  const { vfs } = await createMemoryTestVfs(routerManager, { fileRoot: `${root}/files`, rootMount: true });
  const mounted = new LocalNodeVFS(new FilesystemStore({ rootPath: folder }), routerManager, { file: new DiskFileRegistry({ rootPath: folder, storePath: null }) });
  await mounted.initialize();
  await mkdir(vfs, ADMIN_ACCESS, '/', 'mnt');
  await mkdir(vfs, ADMIN_ACCESS, '/', 'a');
  await vfs.mount(ADMIN_ACCESS, '/mnt', mounted);

  /** Where the store keeps the file at `path`. */
  const stored = async (path: string): Promise<string> => {
    const { id } = await vfs.get(ADMIN_ACCESS, path);
    return `${root}/files/${id.slice(-2)}/${id}`;
  };
  const isThere = (path: string): boolean => {
    try {
      Deno.lstatSync(path);
      return true;
    } catch {
      return false;
    }
  };
  const isSynced = async (path: string, syncs: Synced[]): Promise<boolean> => {
    const inode = await inodeOf(path);
    return syncs.some((each) => each.inode === inode);
  };
  /** A failure of no sync, which notes whether one came while the host had no file at `path` any more. */
  const watching = (path: string) => {
    const late: boolean[] = [];
    return { late, look: () => void late.push(!isThere(path)) as unknown as boolean };
  };

  try {
    await t.step('a tree into a mounted folder: its files, folders and softlinks', async () => {
      await mkdirp(vfs, ADMIN_ACCESS, '/a/tree/sub/empty');
      await mkfile(vfs, ADMIN_ACCESS, '/a/tree', 'one.txt', 'one', 0o444);
      await mkfile(vfs, ADMIN_ACCESS, '/a/tree/sub', 'two.txt', 'two');
      await vfs.create(ADMIN_ACCESS, 'softlink', '/a/tree/sub/empty', 'link', { props: { mode: 0o777, softlink: '/nowhere' } });
      const { late, look } = watching(await stored('/a/tree/one.txt'));

      const { syncs } = await synced(() => vfs.rename(ADMIN_ACCESS, '/a', 'tree', '/mnt', 'tree'), look);

      const expected = ['', '/tree', '/tree/one.txt', '/tree/sub', '/tree/sub/two.txt', '/tree/sub/empty'];
      assertEquals(await Promise.all(expected.map((path) => isSynced(`${folder}${path}`, syncs))), expected.map(() => true));
      assertEquals([late.length, late.includes(true)], [syncs.length, false]);
      assertEquals(syncs.filter(({ size }) => size === 3).length, 2);
      assertEquals([await vfs.exists(ADMIN_ACCESS, '/a/tree'), await Deno.readTextFile(`${folder}/tree/sub/two.txt`)], [false, 'two']);
    });

    await t.step('a file out of it', async () => {
      const { late, look } = watching(`${folder}/tree/one.txt`);
      const { syncs } = await synced(() => vfs.rename(ADMIN_ACCESS, '/mnt/tree', 'one.txt', '/a', 'one.txt'), look);

      const file = await stored('/a/one.txt');
      assertEquals(await Promise.all([file, dirname(file), `${root}/files`].map((path) => isSynced(path, syncs))), [true, true, true]);
      assertEquals([late.length, late.includes(true)], [syncs.length, false]);
      assertEquals([isThere(`${folder}/tree/one.txt`), await readFile(vfs, ADMIN_ACCESS, '/a/one.txt')], [false, 'one']);
    });

    await t.step('many moves in one call, and what fails on the disk alone keeps its source', async () => {
      await mkdir(vfs, ADMIN_ACCESS, '/a', 'many');
      const names = Array.from({ length: 50 }, (_, i) => `f${i}`);
      for (const [i, name] of names.entries()) await mkfile(vfs, ADMIN_ACCESS, '/a/many', name, 'x'.repeat(100 + i));

      const moves = names.map((name) => ({ from: `/a/many/${name}`, to: `/mnt/${name}` }));
      const { result, syncs } = await synced(() => vfs.renameMany(ADMIN_ACCESS, moves), (info) => info.isFile && info.size === 107);

      assertEquals(result.flatMap(({ status }, i) => status === 'rejected' ? [i] : []), [7]);
      assertEquals(await vfs.children(ADMIN_ACCESS, '/a/many').then((children) => children.map(({ name }) => name)), ['f7']);
      assertEquals(await readFile(vfs, ADMIN_ACCESS, '/a/many/f7'), 'x'.repeat(107));
      assertEquals(isThere(`${folder}/f7`), false);
      for (const name of names.filter((name) => name !== 'f7')) assertEquals(await isSynced(`${folder}/${name}`, syncs), true, name);
    });

    await t.step('moves in one call that meet are made in their order', async () => {
      await mkfile(vfs, ADMIN_ACCESS, '/a', 'first', 'first');
      await mkfile(vfs, ADMIN_ACCESS, '/mnt', 'second', 'second');
      await mkfile(vfs, ADMIN_ACCESS, '/a', 'dir', 'dir');
      await mkfile(vfs, ADMIN_ACCESS, '/a', 'inside', 'inside');

      const settled = await vfs.renameMany(ADMIN_ACCESS, [
        { from: '/a/first', to: '/mnt/first' },
        { from: '/mnt/second', to: '/a/first' },
        { from: '/a/dir', to: '/mnt/dir' },
        { from: '/a/dir', to: '/mnt/again' },
      ], { failIfExists: true });

      assertEquals(settled.map(({ status }) => status), ['fulfilled', 'fulfilled', 'fulfilled', 'rejected']);
      assertEquals([await Deno.readTextFile(`${folder}/first`), await readFile(vfs, ADMIN_ACCESS, '/a/first')], ['first', 'second']);
      assertEquals([isThere(`${folder}/second`), isThere(`${folder}/again`)], [false, false]);
    });

    await t.step('a tree the disk does not take stays, and its copy goes', async () => {
      for (const isRefused of [(info: Deno.FileInfo) => info.isFile, (info: Deno.FileInfo) => info.isDirectory]) {
        await synced(() => assertRejects(() => vfs.rename(ADMIN_ACCESS, '/mnt', 'tree', '/a', 'back'), Error, 'Input/output error'), isRefused);
        assertEquals([await Deno.readTextFile(`${folder}/tree/sub/two.txt`), await vfs.exists(ADMIN_ACCESS, '/a/back')], ['two', false]);
      }
    });

    await t.step('what someone put in a copy the disk does not take stays, and the rest of the copy goes', async () => {
      const add = (info: Deno.FileInfo) => {
        if (!info.isFile) return false;
        Deno.writeTextFileSync(`${folder}/refused/sub/theirs.txt`, 'theirs');
        return true;
      };
      await mkdirp(vfs, ADMIN_ACCESS, '/a/refused/sub');
      await mkfile(vfs, ADMIN_ACCESS, '/a/refused', 'top.txt', 'top');
      await mkfile(vfs, ADMIN_ACCESS, '/a/refused/sub', 'ours.txt', 'ours');
      await synced(() => assertRejects(() => vfs.rename(ADMIN_ACCESS, '/a', 'refused', '/mnt', 'refused'), Error, 'Input/output error'), add);

      assertEquals([isThere(`${folder}/refused/top.txt`), isThere(`${folder}/refused/sub/ours.txt`)], [false, false]);
      assertEquals(await Deno.readTextFile(`${folder}/refused/sub/theirs.txt`), 'theirs');
      assertEquals(await readFile(vfs, ADMIN_ACCESS, '/a/refused/sub/ours.txt'), 'ours');
    });

    await t.step('files and folders whose modes let nobody open them', async () => {
      await mkdir(vfs, ADMIN_ACCESS, '/a', 'shut');
      await mkfile(vfs, ADMIN_ACCESS, '/a/shut', 'none.txt', 'none', 0);
      await vfs.update(ADMIN_ACCESS, '/a/shut', { props: { mode: 0o600 } });
      await vfs.rename(ADMIN_ACCESS, '/a', 'shut', '/mnt', 'shut');
      assertEquals([await vfs.exists(ADMIN_ACCESS, '/a/shut'), (await Deno.stat(`${folder}/shut`)).mode! & 0o777], [false, 0o600]);
      await Deno.chmod(`${folder}/shut`, 0o700);
      assertEquals((await Deno.stat(`${folder}/shut/none.txt`)).size, 4);
    });

    await t.step('a user’s failed move or copy leaves nothing, also where the mount lets them not read what they made', async () => {
      // Files on the mount belong to the account EiN runs as, which this user is not
      const user: Access = { uid: 4242, gid: 4242, gids: [] };
      await Deno.chmod(folder, 0o777);
      await vfs.create(ADMIN_ACCESS, 'directory', '/', 'u', { props: { mode: 0o777 } });
      await vfs.create(user, 'file', '/u', 'private.txt', { props: { mode: 0o600 } });
      const written = await vfs.open(user, '/u/private.txt', { mode: 'w' });
      await written.write(new TextEncoder().encode('private'));
      await written.close();

      await synced(() => assertRejects(() => vfs.rename(user, '/u', 'private.txt', '/mnt', 'private.txt')), (info) => info.isFile);
      await assertRejects(() => vfs.copy(user, '/u/private.txt', '/mnt', 'private.txt'));
      assertEquals([isThere(`${folder}/private.txt`), await readFile(vfs, user, '/u/private.txt')], [false, 'private']);
    });

    await t.step('while the disk is waited for, only its owner may write a copy', async () => {
      await mkfile(vfs, ADMIN_ACCESS, '/a', 'open.txt', 'open', 0o666);
      const modes: number[] = [];
      await synced(() => vfs.rename(ADMIN_ACCESS, '/a', 'open.txt', '/mnt', 'open.txt'), (info) => {
        if (info.isFile) modes.push(info.mode! & 0o777);
        return false;
      });
      assertEquals(modes, [0o644]);
    });

    await t.step('one file by two paths in one call moves once', async () => {
      await mkdir(vfs, ADMIN_ACCESS, '/a', 'd');
      await mkfile(vfs, ADMIN_ACCESS, '/a/d', 'f', 'f');
      await vfs.link(ADMIN_ACCESS, '/a/d', '/a', 'd2');
      const settled = await vfs.renameMany(ADMIN_ACCESS, [{ from: '/a/d/f', to: '/mnt/x1' }, { from: '/a/d2/f', to: '/mnt/x2' }]);
      assertEquals([settled.map(({ status }) => status), isThere(`${folder}/x1`), isThere(`${folder}/x2`)], [['fulfilled', 'rejected'], true, false]);
    });

    await t.step('a copy, which keeps its source, waits for no disk', async () => {
      const { syncs } = await synced(() => vfs.copy(ADMIN_ACCESS, '/mnt/tree', '/a', 'copied', { recursive: true }));
      assertEquals([syncs, await readFile(vfs, ADMIN_ACCESS, '/a/copied/sub/two.txt')], [[], 'two']);
    });
  } finally {
    await vfs.dispose();
    await routerManager.dispose();
    await Deno.remove(root, { recursive: true });
  }
});
