/**
 * Shared conformance suite for a position grid (`NodeVFS.gridWithin`): the in-memory store (fast
 * tier) and PgStore over PostGIS (PG tier) count the same cells, for the same readers.
 */

import { assertAlmostEquals, assertEquals, assertRejects } from '@std/assert';
import type { Access } from '../../lib/access/mod.ts';
import { ADMIN_ACCESS } from '../../lib/access/mod.ts';
import { MODE_HIDDEN } from '../../lib/mode/mod.ts';
import type { AttrCondition, NodeAttrs, NodeVFS, PositionCell, PositionGridQuery } from '../../vfs/mod.ts';
import type { QueryVfsFactory } from './query-conformance.ts';

const OWNER: Access = { uid: 5000, gid: 5000, gids: [5000] };
const OTHER: Access = { uid: 6000, gid: 6000, gids: [6000] };
/** An administrator who is not shown hidden nodes. */
const PLAIN_ADMIN: Access = { ...ADMIN_ACCESS, seesHidden: false };

const BOX = { north: 30, south: -30, east: 30, west: -30 };
const PHOTOS: PositionGridQuery = { bounds: BOX, cell: 10, filter: { ownerTypes: ['file'] }, firstBy: 'takenAtUtc' };

const during = (year: number): AttrCondition[] => [
  { ref: 'takenAt', op: 'gte', value: `${year}` },
  { ref: 'takenAt', op: 'lt', value: `${year + 1}` },
];

/** `x:y` of each cell with its count, in key order. */
const counts = (cells: PositionCell[]): Record<string, number> =>
  Object.fromEntries(cells.map((cell): [string, number] => [`${cell.x}:${cell.y}`, cell.count]).sort(([a], [b]) => a < b ? -1 : 1));

const directory = async (vfs: NodeVFS, path: string, props: { mode?: number; uid?: number; gid?: number } = {}): Promise<void> => {
  const at = path.lastIndexOf('/');
  await vfs.create(ADMIN_ACCESS, 'directory', path.slice(0, at) || '/', path.slice(at + 1), { props: { mode: 0o755, uid: 0, gid: 0, ...props } });
};

/** A photo at `path` taken on `date`, and its position; answers both ids. */
const photo = async (vfs: NodeVFS, path: string, [lat, lng]: [number, number], date?: string, mode = 0o755) => {
  const at = path.lastIndexOf('/');
  const attrs: NodeAttrs = date === undefined ? {} : { takenAt: `${date}T12:00:00`, takenAtUtc: `${date}T10:00:00Z` };
  const file = await vfs.create(ADMIN_ACCESS, 'file', path.slice(0, at) || '/', path.slice(at + 1), { props: { mode, uid: 0, gid: 0 }, attrs });
  const position = await point(vfs, path, [lat, lng]);
  return { file: file.id, position };
};

const point = async (vfs: NodeVFS, parent: string, [lat, lng]: [number, number]) => {
  const node = await vfs.create(ADMIN_ACCESS, 'position', parent, 'position', { props: { mode: 0o644, uid: 0, gid: 0 } });
  const handle = await vfs.open(ADMIN_ACCESS, `${parent}/position`, { mode: 'w' });
  await handle.write(new TextEncoder().encode(JSON.stringify({ lat, lng })));
  await handle.close();
  return node.id;
};

export async function runGridConformance(t: Deno.TestContext, factory: QueryVfsFactory) {
  const { vfs, dispose } = await factory();
  const grid = (query: Partial<PositionGridQuery> = {}, access = ADMIN_ACCESS) => vfs.gridWithin(access, { ...PHOTOS, ...query });

  try {
    await directory(vfs, '/album');
    await directory(vfs, '/places');
    const a = await photo(vfs, '/album/a.jpg', [1, 1], '2010-05-01');
    const b = await photo(vfs, '/album/b.jpg', [3, 5], '2012-05-01');
    const c = await photo(vfs, '/album/c.jpg', [-1, -1], '2012-06-01');
    await photo(vfs, '/album/undated.jpg', [10, 0]);
    await photo(vfs, '/album/far.jpg', [50, 50], '2012-05-01');
    // A position under a directory: no file's.
    await point(vfs, '/places', [2, 2]);

    await t.step('a cell counts its positions, and has their mean and the lowest of their ids', async () => {
      const cells = await grid();
      assertEquals(counts(cells), { '-1:-1': 1, '0:0': 2, '0:1': 1 });
      assertEquals([cells[0].x, cells[0].y, cells[0].id], [0, 0, [a.position, b.position].sort()[0]]);
      assertAlmostEquals(cells[0].lat, 2);
      assertAlmostEquals(cells[0].lng, 3);
      assertEquals(cells.find((cell) => cell.x === -1)?.id, c.position);
    });

    await t.step('the filter chooses whose positions are counted', async () => {
      assertEquals(counts(await grid({ filter: undefined })), { '-1:-1': 1, '0:0': 3, '0:1': 1 });
      assertEquals(counts(await grid({ filter: { notOwnerTypes: ['file'] } })), { '0:0': 1 });
      assertEquals(await grid({ filter: { ownerTypes: [] } }), []);
    });

    await t.step('ids are named while the whole grid counts at most listUpTo', async () => {
      const listed = await grid({ listUpTo: 4 });
      assertEquals(listed[0].ids?.toSorted(), [a.position, b.position].sort());
      assertEquals(listed.every((cell) => cell.ids?.length === cell.count), true);
      assertEquals((await grid({ listUpTo: 3 })).some((cell) => 'ids' in cell), false);
      assertEquals((await grid()).some((cell) => 'ids' in cell), false);
    });

    await t.step('ownerIds and where judge the owner', async () => {
      assertEquals(counts(await grid({ ownerIds: [a.file, c.file] })), { '-1:-1': 1, '0:0': 1 });
      assertEquals(await grid({ ownerIds: [] }), []);
      assertEquals(counts(await grid({ where: during(2012) })), { '-1:-1': 1, '0:0': 1 });
      assertEquals(counts(await grid({ where: during(2012), ownerIds: [a.file, b.file] })), { '0:0': 1 });
      assertEquals(counts(await grid({ where: [{ ref: 'takenAt', op: 'missing' }] })), { '0:1': 1 });
    });

    await t.step('a position under two files counts once, dated by the first', async () => {
      const old = await photo(vfs, '/album/shared-old.jpg', [-15, -15], '2003-04-01');
      await vfs.create(ADMIN_ACCESS, 'file', '/album', 'shared-new.jpg', {
        props: { mode: 0o755, uid: 0, gid: 0 },
        attrs: { takenAt: '2024-04-01T12:00:00', takenAtUtc: '2024-04-01T10:00:00Z' },
      });
      await vfs.create(ADMIN_ACCESS, 'file', '/album', 'shared-undated.jpg', { props: { mode: 0o755, uid: 0, gid: 0 } });
      for (const name of ['shared-new.jpg', 'shared-undated.jpg']) await vfs.link(ADMIN_ACCESS, '/album/shared-old.jpg/position', `/album/${name}`, 'position');

      const near = { bounds: { north: -10, south: -20, east: -10, west: -20 } };
      assertEquals(counts(await grid(near)), { '-2:-2': 1 });
      assertEquals(counts(await grid({ ...near, where: during(2003) })), { '-2:-2': 1 });
      assertEquals(await grid({ ...near, where: during(2024) }), []);
      assertEquals(counts(await grid({ ...near, ownerIds: [old.file] })), { '-2:-2': 1 });
    });

    await t.step('notWithin leaves out the owners in a tree, however deep', async () => {
      const near = { bounds: { north: 29, south: 21, east: 29, west: 21 } };
      await directory(vfs, '/staging');
      await directory(vfs, '/staging/inbox');
      await directory(vfs, '/staging/inbox/day');
      await photo(vfs, '/staging/top.jpg', [25, 25], '2012-05-01');
      await photo(vfs, '/staging/inbox/day/deep.jpg', [25, 25], '2012-05-01');
      await photo(vfs, '/album/kept.jpg', [25, 25], '2012-05-01');

      assertEquals(counts(await grid(near)), { '2:2': 3 });
      assertEquals(counts(await grid({ ...near, notWithin: ['/staging'] })), { '2:2': 1 });
      assertEquals(counts(await grid({ ...near, notWithin: ['/staging/inbox'], where: during(2012) })), { '2:2': 2 });
      assertEquals(counts(await grid({ ...near, notWithin: ['/no-such-tree'] })), { '2:2': 3 });

      // Under a file in the tree and one outside it, a position is still the other file's.
      await vfs.create(ADMIN_ACCESS, 'file', '/album', 'sorted.jpg', { props: { mode: 0o755, uid: 0, gid: 0 } });
      await vfs.link(ADMIN_ACCESS, '/staging/top.jpg/position', '/album/sorted.jpg', 'position');
      assertEquals(counts(await grid({ ...near, notWithin: ['/staging'] })), { '2:2': 2 });
      assertEquals(counts(await grid({ ...near, notWithin: ['/staging'], where: during(2012) })), { '2:2': 1 });

      // A file in the tree and outside it is in the tree.
      await vfs.link(ADMIN_ACCESS, '/album/kept.jpg', '/staging/inbox', 'kept.jpg');
      assertEquals(counts(await grid({ ...near, notWithin: ['/staging'] })), { '2:2': 1 });
    });

    await t.step('a reader is counted only what it can reach and read', async () => {
      const near = { bounds: { north: 19, south: 11, east: -11, west: -19 } };
      await directory(vfs, '/private', { mode: 0o700, uid: OWNER.uid, gid: OWNER.gid });
      await photo(vfs, '/private/mine.jpg', [15, -15], '2012-05-01');
      await photo(vfs, '/album/open.jpg', [15, -15], '2012-05-01');
      await photo(vfs, '/album/hidden.jpg', [15, -15], '2012-05-01', 0o755 | MODE_HIDDEN);
      // Its position is reached through it, but its attrs are not for others to read.
      await photo(vfs, '/album/unread.jpg', [15, -15], '2012-05-01', 0o711);

      const seen = async (access: Access, query: Partial<PositionGridQuery> = {}) => counts(await grid({ ...near, ...query }, access));
      assertEquals(await seen(ADMIN_ACCESS), { '-2:1': 4 });
      assertEquals(await seen(PLAIN_ADMIN), { '-2:1': 3 });
      assertEquals(await seen(OWNER), { '-2:1': 3 });
      assertEquals(await seen(OTHER), { '-2:1': 2 });
      assertEquals(await seen(OTHER, { where: during(2012) }), { '-2:1': 1 });
      assertEquals(await seen(OTHER, { where: during(2012), notWithin: ['/album'] }), {});
      assertEquals(await seen(OWNER, { where: during(2012), notWithin: ['/album'] }), { '-2:1': 1 });
    });

    await t.step('an owner the reader cannot pass through does not stand for a shared position', async () => {
      const near = { bounds: { north: -21, south: -29, east: 29, west: 21 } };
      await photo(vfs, '/private/first.jpg', [-25, 25], '2001-05-01');
      await vfs.create(ADMIN_ACCESS, 'file', '/album', 'second.jpg', {
        props: { mode: 0o755, uid: 0, gid: 0 },
        attrs: { takenAt: '2015-05-01T12:00:00', takenAtUtc: '2015-05-01T10:00:00Z' },
      });
      await vfs.link(ADMIN_ACCESS, '/private/first.jpg/position', '/album/second.jpg', 'position');

      assertEquals(counts(await grid({ ...near, where: during(2001) }, OWNER)), { '2:-3': 1 });
      assertEquals(await grid({ ...near, where: during(2001) }, OTHER), []);
      assertEquals(counts(await grid({ ...near, where: during(2015) }, OTHER)), { '2:-3': 1 });
      assertEquals(await grid({ ...near, notWithin: ['/album'] }, OTHER), []);
    });

    await t.step('a cell that is no size and an attr that is no name are refused', async () => {
      await assertRejects(() => grid({ cell: 0 }), Error, 'invalid grid cell');
      await assertRejects(() => grid({ firstBy: "a'b" }), Error, 'invalid attribute name');
    });
  } finally {
    await dispose();
  }
}
