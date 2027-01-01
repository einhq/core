import { assert, assertEquals } from '@std/assert';
import type { Access } from '../../lib/access/mod.ts';
import { ADMIN_ACCESS } from '../../lib/access/mod.ts';
import { isTrashPath } from '../../lib/paths.ts';
import type { NodeAttrs, NodeVFS } from '../mod.ts';
import type { FindLinksOptions } from '../query.ts';
import { mkdir } from './helpers.ts';

const OWNER: Access = { uid: 5000, gid: 5000, gids: [5000] };
const OTHER: Access = { uid: 5001, gid: 5001, gids: [5001] };

/**
 * A node moved into a user's trash keeps its id and has no path for anyone — admin included — to
 * id lookups, attr queries and `resolveId`, so every list built on them drops it; its trash path
 * still opens directly, and moving it back gives it its path again. A softlink in a trash is found
 * by `findLinks`, and any node by `query`, when asked for with `trashed`.
 */
export async function trashCases(vfs: NodeVFS, step: (name: string, fn: () => Promise<void>) => Promise<unknown>): Promise<void> {
  await mkdir(vfs, ADMIN_ACCESS, '/', 'home', 0o755);
  await mkdir(vfs, ADMIN_ACCESS, '/home', 'owner', 0o755);
  await vfs.update(ADMIN_ACCESS, '/home/owner', { props: { uid: OWNER.uid, gid: OWNER.gid } });
  await mkdir(vfs, OWNER, '/home/owner', '.trash', 0o700);
  await mkdir(vfs, OWNER, '/home/owner/.trash', 'entry', 0o700);
  await mkdir(vfs, ADMIN_ACCESS, '/', 'pictures', 0o777);
  const photo = await vfs.create(OWNER, 'file', '/pictures', 'p.jpg', { props: { mode: 0o664 }, attrs: { name: 'p.jpg', mark: 'trash-case' } });
  const query = { types: ['file'], where: [{ ref: 'mark', op: 'eq' as const, value: 'trash-case' }], limit: 10 };

  await step('a live file has its path', async () => {
    assertEquals((await vfs.resolveIdPaths(ADMIN_ACCESS, [photo.id])).get(photo.id), ['/pictures/p.jpg']);
    assertEquals((await vfs.query(ADMIN_ACCESS, query)).map((entry) => entry.absPath), ['/pictures/p.jpg']);
  });

  const link = { props: { mode: 0o777, softlink: '/pictures/p.jpg' } };
  await mkdir(vfs, OWNER, '/home/owner', 'album', 0o755);
  await vfs.create(OWNER, 'softlink', '/home/owner/album', 'p.jpg', link);
  await vfs.create(OWNER, 'softlink', '/home/owner/album', 'relative.jpg', { props: { mode: 0o777, softlink: '../../../pictures/p.jpg' } });
  const owner = await vfs.get(OWNER, '/home/owner');
  await vfs.update(OWNER, '/home/owner/.trash/entry', { attrs: { origPath: '/home/owner/album', origParentId: owner.id } });
  await vfs.rename(OWNER, '/home/owner', 'album', '/home/owner/.trash/entry', 'album', { failIfExists: true });

  // One in a batch, whose folder moved up a level after it was trashed: it returns to where the folder is now.
  const trips = await mkdir(vfs, OWNER, '/home/owner', 'trips', 0o755);
  await vfs.create(OWNER, 'softlink', '/home/owner/trips', 'moved.jpg', { props: { mode: 0o777, softlink: '../pictures/p.jpg' } });
  await mkdir(vfs, OWNER, '/home/owner/.trash', 'batch', 0o700);
  await mkdir(vfs, OWNER, '/home/owner/.trash/batch', 'entry', 0o700);
  await vfs.update(OWNER, '/home/owner/.trash/batch/entry', { attrs: { origPath: '/home/owner/trips/moved.jpg', origParentId: trips.id } });
  await vfs.rename(OWNER, '/home/owner/trips', 'moved.jpg', '/home/owner/.trash/batch/entry', 'moved.jpg', { failIfExists: true });
  await vfs.rename(ADMIN_ACCESS, '/home/owner', 'trips', '/', 'trips', { failIfExists: true });

  await step('a link in a trash is found only when asked for, and only by who may open that trash', async () => {
    const find = async (access: Access, opts?: FindLinksOptions, limit?: number) =>
      (await vfs.findLinks(access, '/pictures/p.jpg', limit, opts)).map((found) => found.absPath).sort();
    const trashed = ['/home/owner/.trash/batch/entry/moved.jpg', '/home/owner/.trash/entry/album/p.jpg', '/home/owner/.trash/entry/album/relative.jpg'];
    for (const access of [ADMIN_ACCESS, OWNER]) {
      assertEquals(await find(access), []);
      assertEquals(await find(access, { trashed: true }), trashed);
      assertEquals(await find(access, { trashed: true, listed: true }), trashed);
      assertEquals((await find(access, { trashed: true }, 1)).length, 1);
    }
    assertEquals(await find(OTHER, { trashed: true }), []);

    // An entry its user wrote something else on says nothing, and stops nobody's lookup.
    await mkdir(vfs, OWNER, '/home/owner/.trash', 'odd', 0o700);
    await vfs.create(OWNER, 'softlink', '/home/owner/.trash/odd', 'odd.jpg', { props: { mode: 0o777, softlink: '../nowhere' } });
    const odd: NodeAttrs[] = [
      { origPath: 5 },
      { origPath: '/home/owner/odd.jpg', origParentId: { not: 'an id' } },
      { origPath: '/home/owner/odd.jpg', origParentId: 'no such id' },
    ];
    for (const attrs of odd) {
      await vfs.update<NodeAttrs>(OWNER, '/home/owner/.trash/odd', { attrs });
      assertEquals(await find(ADMIN_ACCESS, { trashed: true }), trashed);
    }

    await vfs.create(OWNER, 'softlink', '/pictures', 'again.jpg', link);
    assertEquals(await find(ADMIN_ACCESS), ['/pictures/again.jpg']);
    assertEquals(await find(ADMIN_ACCESS, { trashed: true }), [...trashed, '/pictures/again.jpg']);
    await vfs.unlink(OWNER, '/pictures/again.jpg', '/pictures', { follow: false });
  });

  await vfs.rename(OWNER, '/pictures', 'p.jpg', '/home/owner/.trash/entry', 'p.jpg', { failIfExists: true });

  await step('a trashed file has no path for anyone, and drops out of queries', async () => {
    for (const access of [ADMIN_ACCESS, OWNER]) {
      assertEquals((await vfs.resolveIdPaths(access, [photo.id])).get(photo.id), undefined);
      assertEquals(await vfs.query(access, query), []);
      assertEquals(await vfs.resolveId(access, photo.id), []);
    }
  });

  await step('a query asked for what is in a trash answers it at its path there, and only to who may open that trash', async () => {
    for (const access of [ADMIN_ACCESS, OWNER]) {
      assertEquals((await vfs.query(access, { ...query, trashed: true })).map((entry) => entry.absPath), ['/home/owner/.trash/entry/p.jpg']);
    }
    assertEquals(await vfs.query(OTHER, { ...query, trashed: true }), []);
  });

  await step('its trash path still opens, and the node is the same one', async () => {
    const node = await vfs.get(OWNER, '/home/owner/.trash/entry/p.jpg');
    assertEquals(node.id, photo.id);
  });

  await vfs.rename(OWNER, '/home/owner/.trash/entry', 'p.jpg', '/pictures', 'p.jpg', { failIfExists: true });

  await step('restored, it has its path again', async () => {
    assertEquals((await vfs.resolveIdPaths(ADMIN_ACCESS, [photo.id])).get(photo.id), ['/pictures/p.jpg']);
    assertEquals((await vfs.query(OWNER, query)).map((entry) => entry.absPath), ['/pictures/p.jpg']);
  });

  await step('which paths count as trash', () => {
    assert(isTrashPath('/home/owner/.trash'));
    assert(isTrashPath('/home/owner/.trash/entry/p.jpg'));
    assert(!isTrashPath('/home/owner/.trashcan/p.jpg'));
    assert(!isTrashPath('/home/.trash/p.jpg'));
    assert(!isTrashPath('/archive/home/owner/.trash/p.jpg'));
    return Promise.resolve();
  });
}
