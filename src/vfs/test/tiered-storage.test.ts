/**
 * End-to-end tiered storage: drives a real LocalNodeVFS whose file registry
 * fans out to two distinct on-disk roots (disk + volatile) and a memory db
 * backend, and asserts a node's bytes physically land on the root its attrs
 * select — through the real create -> open -> write -> stat -> delete path.
 */

import { assert, assertEquals, assertRejects, assertStringIncludes } from '@std/assert';
import { basename, dirname } from '@std/path';
import { toText } from '@std/streams/to-text';
import { createHash } from 'node:crypto';
import { ADMIN_ACCESS } from '../../lib/access/mod.ts';
import { RouterManager } from '../../managers/router/mod.ts';
import { MemoryBlobRegistry, PgBlobRegistry } from '../../registries/blob/mod.ts';
import { DiskFileRegistry, TieredFileRegistry } from '../../registries/file/mod.ts';
import type { FileTier } from '../../registries/file/types.ts';
import { InMemoryStore } from '../../stores/memory/index.ts';
import { PgStore } from '../../stores/pg/index.ts';
import { pgTest, pgTestContext } from '../../testing/gates.ts';
import { LocalNodeVFS, NodeAccessDeniedError, NodeInvalidOperationError, NodeNotFoundError, type NodeStore, NodeTierImmutableError } from '../mod.ts';

const enc = new TextEncoder();

Deno.test('tiered storage routes bytes to the physical tier root', async (t) => {
  const diskRoot = await Deno.makeTempDir({ prefix: 'mrx-disk-' });
  const volatileRoot = await Deno.makeTempDir({ prefix: 'mrx-vol-' });

  const routerManager = new RouterManager();
  await routerManager.init();
  routerManager.release();

  const vfs = new LocalNodeVFS(new InMemoryStore({}), routerManager, {
    file: new TieredFileRegistry({
      disk: new DiskFileRegistry({ rootPath: diskRoot }),
      volatile: new DiskFileRegistry({ rootPath: volatileRoot }),
      db: new MemoryBlobRegistry(),
    }),
  });
  await vfs.initialize();

  const write = async (name: string, attrs: Record<string, unknown>, body: string): Promise<string> => {
    // tier is an immutable node prop; split it out of the attrs bag.
    const { tier, ...rest } = attrs as { tier?: FileTier } & Record<string, unknown>;
    await vfs.create(ADMIN_ACCESS, 'file', '/', name, { props: tier ? { tier } : undefined, attrs: rest });
    const handle = await vfs.open(ADMIN_ACCESS, `/${name}`, { mode: 'w' });
    await handle.write(enc.encode(body));
    await handle.close();
    return (await vfs.get(ADMIN_ACCESS, `/${name}`)).id;
  };
  const onDisk = (root: string, id: string) => Deno.stat(`${root}/${id.slice(-2)}/${id}`).then(() => true).catch(() => false);
  const readBack = async (name: string): Promise<string> => {
    const handle = await vfs.open(ADMIN_ACCESS, `/${name}`, { mode: 'r' });
    try {
      return await toText(handle.readable);
    } finally {
      await handle.close();
    }
  };

  let origId = '';
  let thumbId = '';
  let dbId = '';

  try {
    await t.step('original (no sourceId) -> disk root', async () => {
      origId = await write('orig.jpg', { name: 'orig.jpg', mimetype: 'image/jpeg', size: 0 }, 'ORIGINAL');
      assert(await onDisk(diskRoot, origId), 'original bytes on disk root');
      assert(!(await onDisk(volatileRoot, origId)), 'original not on volatile root');
      assertStringIncludes((await vfs.stat(ADMIN_ACCESS, '/orig.jpg')).path as string, diskRoot);
    });

    await t.step('rendition (sourceId, not frozen) -> volatile root', async () => {
      thumbId = await write('thumb.webp', { name: 'thumb.webp', mimetype: 'image/webp', size: 0, sourceId: origId }, 'THUMB');
      assert(await onDisk(volatileRoot, thumbId), 'rendition bytes on volatile root');
      assert(!(await onDisk(diskRoot, thumbId)), 'rendition not on disk root');
      assertStringIncludes((await vfs.stat(ADMIN_ACCESS, '/thumb.webp')).path as string, volatileRoot);
    });

    await t.step('db-tier file -> neither disk root (PostgreSQL LOB / memory)', async () => {
      dbId = await write('note.md', { name: 'note.md', mimetype: 'text/markdown', size: 0, tier: 'db' }, 'NOTE');
      assert(!(await onDisk(diskRoot, dbId)), 'db file not on disk root');
      assert(!(await onDisk(volatileRoot, dbId)), 'db file not on volatile root');
    });

    await t.step('all three read back byte-exact through the VFS', async () => {
      assertEquals(await readBack('orig.jpg'), 'ORIGINAL');
      assertEquals(await readBack('thumb.webp'), 'THUMB');
      assertEquals(await readBack('note.md'), 'NOTE');
    });

    await t.step('tier is immutable once set', async () => {
      // changing a set tier is rejected (bytes would be stranded)
      await assertRejects(
        () => vfs.update(ADMIN_ACCESS, '/note.md', { props: { tier: 'disk' } }),
        NodeTierImmutableError,
      );
      // setting a tier on a file that never had one is likewise rejected (create-only)
      await assertRejects(
        () => vfs.update(ADMIN_ACCESS, '/orig.jpg', { props: { tier: 'db' } }),
        NodeTierImmutableError,
      );
      // re-sending the identical value is a no-op and content is intact
      await vfs.update(ADMIN_ACCESS, '/note.md', { props: { tier: 'db' } });
      assertEquals(await readBack('note.md'), 'NOTE');
    });

    await t.step('a frozen file is read-only on disk, and writable again once the mark is lifted', async () => {
      const mode = async (name: string) => (await Deno.stat((await vfs.stat(ADMIN_ACCESS, `/${name}`)).path as string)).mode! & 0o777;
      const before = await mode('orig.jpg');
      assert(before & 0o200, 'an original starts writable');

      await vfs.update(ADMIN_ACCESS, '/orig.jpg', { attrs: { frozen: true } });
      assertEquals(await mode('orig.jpg'), before & ~0o222);

      // A copy is frozen, on disk too, and keeps what was frozen readable through the VFS
      await vfs.copy(ADMIN_ACCESS, '/orig.jpg', '/', 'orig-copy.jpg');
      assertEquals((await vfs.get(ADMIN_ACCESS, '/orig-copy.jpg')).attrs.frozen, true);
      assertEquals((await mode('orig-copy.jpg')) & 0o222, 0);
      assertEquals(await readBack('orig-copy.jpg'), 'ORIGINAL');

      await vfs.update(ADMIN_ACCESS, '/orig.jpg', { attrs: { frozen: null } });
      assertEquals(await mode('orig.jpg'), (before & ~0o222) | 0o200);
      const handle = await vfs.open(ADMIN_ACCESS, '/orig.jpg', { mode: 'w' });
      await handle.write(enc.encode('ORIGINAL'));
      await handle.close();
    });

    await t.step('a copy is on the volatile tier only where it is made again from the file copied with it', async () => {
      const child = async (parent: string, name: string, attrs: Record<string, unknown>, body: string) => {
        await vfs.create(ADMIN_ACCESS, 'file', parent, name, { attrs });
        await vfs.replace(ADMIN_ACCESS, `${parent}/${name}`, enc.encode(body));
      };
      await vfs.create(ADMIN_ACCESS, 'group', '/', 'album');
      await child('/album', 'boat.jpg', { mimetype: 'image/jpeg' }, 'BOAT');
      const { id: sourceId } = await vfs.get(ADMIN_ACCESS, '/album/boat.jpg');
      await child('/album/boat.jpg', 'small.avif', { mimetype: 'image/avif', sourceId }, 'SMALL');
      await child('/album/boat.jpg', 'boat.raw', { mimetype: 'image/x-raw' }, 'RAW BYTES');
      await vfs.update(ADMIN_ACCESS, '/album/boat.jpg/boat.raw', { attrs: { sourceId, frozen: true } });

      await vfs.copy(ADMIN_ACCESS, '/album', '/', 'copied', { recursive: true });
      await vfs.copy(ADMIN_ACCESS, '/album/boat.jpg/small.avif', '/', 'mine.avif');
      const source = (await vfs.get(ADMIN_ACCESS, '/copied/boat.jpg')).id;
      const small = await vfs.get(ADMIN_ACCESS, '/copied/boat.jpg/small.avif');
      const raw = await vfs.get(ADMIN_ACCESS, '/copied/boat.jpg/boat.raw');
      const mine = await vfs.get(ADMIN_ACCESS, '/mine.avif');

      assertEquals([small.attrs.sourceId, raw.attrs.sourceId, mine.attrs.sourceId], [source, source, sourceId]);
      assertEquals([await onDisk(volatileRoot, small.id), await onDisk(diskRoot, small.id)], [true, false]);
      for (const { id } of [raw, mine]) assertEquals([await onDisk(volatileRoot, id), await onDisk(diskRoot, id)], [false, true]);
      assertEquals([await readBack('copied/boat.jpg/boat.raw'), await readBack('mine.avif')], ['RAW BYTES', 'SMALL']);
      assertEquals(raw.attrs.frozen, true);

      // What is on the disk tier stays there in a copy of the copy, and so does a rendition beside its file.
      await vfs.update(ADMIN_ACCESS, '/copied/boat.jpg/boat.raw', { attrs: { frozen: null } });
      await vfs.copy(ADMIN_ACCESS, '/copied/boat.jpg/small.avif', '/copied', 'beside.avif');
      await vfs.copy(ADMIN_ACCESS, '/copied', '/', 'again', { recursive: true });
      for (const [name, body] of [['boat.jpg/boat.raw', 'RAW BYTES'], ['beside.avif', 'SMALL']]) {
        assert(await onDisk(diskRoot, (await vfs.get(ADMIN_ACCESS, `/again/${name}`)).id), name);
        assertEquals(await readBack(`again/${name}`), body);
      }
    });

    /** What each tier's folder has for a file, and the tier its node says. */
    const where = async (path: string) => {
      const { id, props } = await vfs.get(ADMIN_ACCESS, path);
      const [disk, volatile] = await Promise.all([diskRoot, volatileRoot].map((root) => Deno.readTextFile(`${root}/${id.slice(-2)}/${id}`).catch(() => undefined)));
      return { tier: props.tier, disk, volatile };
    };

    await t.step('a version whose mark is lifted is read, copied and written on the disk tier', async () => {
      const raw = '/album/boat.jpg/boat.raw';
      const { id } = await vfs.get(ADMIN_ACCESS, raw);
      await vfs.update(ADMIN_ACCESS, raw, { attrs: { frozen: null } });
      assertEquals([await where(raw), await readBack(raw.slice(1))], [{ tier: 'disk', disk: 'RAW BYTES', volatile: undefined }, 'RAW BYTES']);
      assertEquals((await vfs.statMany(ADMIN_ACCESS, [id])).get(id)?.status, 'fulfilled');
      await vfs.copy(ADMIN_ACCESS, raw, '/', 'lifted.raw');
      assertEquals(await readBack('lifted.raw'), 'RAW BYTES');
      await vfs.replace(ADMIN_ACCESS, raw, enc.encode('NEW BYTES'));
      await vfs.update(ADMIN_ACCESS, raw, { attrs: { frozen: true } });
      assertEquals([await where(raw), await readBack(raw.slice(1))], [{ tier: 'disk', disk: 'NEW BYTES', volatile: undefined }, 'NEW BYTES']);
    });

    await t.step('a file whose attrs would have it looked for on another tier goes to the disk tier', async () => {
      for (
        const [name, sourceId, change] of [['froze.avif', origId, { frozen: true }], ['own.avif', origId, { sourceId: null }], ['made.jpg', undefined, {
          sourceId: origId,
        }]] as const
      ) {
        await write(name, { mimetype: 'image/avif', ...(sourceId ? { sourceId } : {}) }, 'SMALL');
        await vfs.update(ADMIN_ACCESS, `/${name}`, { attrs: change as Record<string, unknown> });
        assertEquals([await where(`/${name}`), await readBack(name)], [{ tier: 'disk', disk: 'SMALL', volatile: undefined }, 'SMALL'], name);
      }
      assertEquals((await Deno.stat((await vfs.stat(ADMIN_ACCESS, '/froze.avif')).path as string)).mode! & 0o222, 0);

      // One without content yet goes where its attrs say when it is written.
      await vfs.create(ADMIN_ACCESS, 'file', '/', 'new.avif', { attrs: { mimetype: 'image/avif' } });
      await vfs.update(ADMIN_ACCESS, '/new.avif', { attrs: { sourceId: origId } });
      await vfs.replace(ADMIN_ACCESS, '/new.avif', enc.encode('SMALL'));
      const { tier, volatile } = await where('/new.avif');
      assertEquals([tier, volatile], [undefined, 'SMALL']);
    });

    await t.step('a rendition whose content cannot be kept is not changed', async () => {
      const gone = await write('gone.avif', { mimetype: 'image/avif', sourceId: origId }, 'GONE');
      await Deno.remove(`${volatileRoot}/${gone.slice(-2)}/${gone}`);
      const other = await write('other.avif', { mimetype: 'image/avif', sourceId: origId }, 'OTHER');
      await Deno.writeTextFile(`${volatileRoot}/${other.slice(-2)}/${other}`, 'WRONG');
      await vfs.create(ADMIN_ACCESS, 'file', '/', 'marked.avif', {
        attrs: { mimetype: 'image/avif', sourceId: origId, size: 0, lostAt: '2026-01-01T00:00:00.000Z', lostSize: 4 },
      });
      for (const name of ['gone', 'other', 'marked']) {
        await assertRejects(() => vfs.update(ADMIN_ACCESS, `/${name}.avif`, { attrs: { frozen: true } }), NodeInvalidOperationError, 'cannot be put with the originals');
        const { attrs, props } = await vfs.get(ADMIN_ACCESS, `/${name}.avif`);
        assertEquals([attrs.frozen, props.tier], [undefined, undefined], name);
      }
      assertEquals((await where('/other.avif')).volatile, 'WRONG');
    });

    await t.step('many files updated at once are each put where they belong', async () => {
      const names = ['many-1.raw', 'many-2.raw', 'many-3.avif', 'many-4.jpg'];
      for (const name of names) await write(name, { mimetype: 'image/avif', ...(name.endsWith('.avif') ? { sourceId: origId } : {}) }, name);
      const refs = names.map((name) => `/${name}`);
      const tiers = async () => await Promise.all(refs.map(async (ref) => (await vfs.get(ADMIN_ACCESS, ref)).props.tier));
      await vfs.updateEach(ADMIN_ACCESS, refs.slice(0, 2).map((ref) => ({ ref, attrs: { sourceId: origId, frozen: true } })));
      assertEquals(await tiers(), [undefined, undefined, undefined, undefined]);
      const settled = await vfs.updateMany(ADMIN_ACCESS, refs, { attrs: { frozen: null } });
      assertEquals([settled.every(({ status }) => status === 'fulfilled'), await tiers()], [true, ['disk', 'disk', undefined, undefined]]);
      await vfs.updateEach(ADMIN_ACCESS, refs.map((ref) => ({ ref, attrs: { sourceId: null } })));
      assertEquals(await tiers(), ['disk', 'disk', 'disk', undefined]);
      for (const name of names) {
        assertEquals([await readBack(name), await where(`/${name}`)], [name, { tier: name === 'many-4.jpg' ? undefined : 'disk', disk: name, volatile: undefined }]);
      }
    });

    await t.step('a version an earlier release lifted the mark of is read and copied from the disk tier', async () => {
      const { id } = await vfs.create(ADMIN_ACCESS, 'file', '/', 'earlier.raw', { attrs: { mimetype: 'image/x-raw', sourceId: origId, size: 9 } });
      await Deno.mkdir(`${diskRoot}/${id.slice(-2)}`, { recursive: true });
      await Deno.writeTextFile(`${diskRoot}/${id.slice(-2)}/${id}`, 'RAW BYTES');
      assertEquals([(await vfs.statMany(ADMIN_ACCESS, [id])).get(id)?.status, await readBack('earlier.raw')], ['rejected', 'RAW BYTES']);
      assertEquals([(await vfs.stat(ADMIN_ACCESS, '/earlier.raw')).size, (await vfs.statX(ADMIN_ACCESS, '/earlier.raw')).size], [9, 9]);
      await vfs.copy(ADMIN_ACCESS, '/earlier.raw', '/', 'earlier-copy.raw');
      assertEquals(await readBack('earlier-copy.raw'), 'RAW BYTES');
      // Copied with its file it stays with the originals, and so does what is written to it.
      await write('photo.jpg', { mimetype: 'image/jpeg' }, 'PHOTO');
      const photo = (await vfs.get(ADMIN_ACCESS, '/photo.jpg')).id;
      const lifted = await vfs.create(ADMIN_ACCESS, 'file', '/photo.jpg', 'photo.raw', { attrs: { mimetype: 'image/x-raw', sourceId: photo, size: 9 } });
      await Deno.mkdir(`${diskRoot}/${lifted.id.slice(-2)}`, { recursive: true });
      await Deno.writeTextFile(`${diskRoot}/${lifted.id.slice(-2)}/${lifted.id}`, 'RAW BYTES');
      await vfs.copy(ADMIN_ACCESS, '/photo.jpg', '/', 'photo-copy.jpg', { recursive: true });
      assertEquals(await where('/photo-copy.jpg/photo.raw'), { tier: 'disk', disk: 'RAW BYTES', volatile: undefined });
      const handle = await vfs.open(ADMIN_ACCESS, '/photo.jpg/photo.raw', { mode: 'a' });
      await handle.write(enc.encode('+MORE'));
      await handle.close();
      assertEquals(await readBack('photo.jpg/photo.raw'), 'RAW BYTES+MORE');
      await vfs.replace(ADMIN_ACCESS, '/photo.jpg/photo.raw', enc.encode('NEW'));
      assertEquals([(await where('/photo.jpg/photo.raw')).disk, await readBack('photo.jpg/photo.raw')], ['NEW', 'NEW']);

      await vfs.update(ADMIN_ACCESS, '/earlier.raw', { attrs: { frozen: true } });
      assertEquals([await where('/earlier.raw'), await readBack('earlier.raw')], [{ tier: 'disk', disk: 'RAW BYTES', volatile: undefined }, 'RAW BYTES']);
    });

    await t.step('deleting a rendition frees the volatile root', async () => {
      await vfs.unlink(ADMIN_ACCESS, '/thumb.webp', '/');
      assert(!(await onDisk(volatileRoot, thumbId)), 'rendition bytes removed from volatile root');
    });
  } finally {
    await vfs.dispose();
    await routerManager.dispose();
    await Deno.remove(diskRoot, { recursive: true });
    await Deno.remove(volatileRoot, { recursive: true });
  }
});

const moveSteps = async (store: NodeStore): Promise<void> => {
  const diskRoot = await Deno.makeTempDir({ prefix: 'mrx-disk-' });
  const volatileRoot = await Deno.makeTempDir({ prefix: 'mrx-vol-' });
  const routerManager = new RouterManager();
  await routerManager.init();
  routerManager.release();

  let copied = async () => {};
  let reading = async () => {};
  class Volatile extends DiskFileRegistry {
    override async open(...args: Parameters<DiskFileRegistry['open']>) {
      const handle = await super.open(...args);
      await reading();
      return handle;
    }
  }
  class Tiers extends TieredFileRegistry {
    override async copyToDisk(...args: Parameters<TieredFileRegistry['copyToDisk']>) {
      const stat = await super.copyToDisk(...args);
      await copied();
      return stat;
    }
  }
  const vfs = new LocalNodeVFS(store, routerManager, {
    file: new Tiers({ disk: new DiskFileRegistry({ rootPath: diskRoot }), volatile: new Volatile({ rootPath: volatileRoot }) }),
  });
  await vfs.initialize();
  const make = async (name: string) => {
    await vfs.create(ADMIN_ACCESS, 'file', '/', name, { attrs: { mimetype: 'image/avif', sourceId: 'elsewhere' } });
    await vfs.replace(ADMIN_ACCESS, `/${name}`, enc.encode('SMALL'));
    return (await vfs.get(ADMIN_ACCESS, `/${name}`)).id;
  };
  const on = async (id: string) => await Promise.all([diskRoot, volatileRoot].map((root) => Deno.readTextFile(`${root}/${id.slice(-2)}/${id}`).catch(() => undefined)));

  try {
    const changed = await make('changed');
    copied = async () => void await vfs.update(ADMIN_ACCESS, '/changed', { attrs: { size: 7 } });
    await assertRejects(() => vfs.moveToDisk(ADMIN_ACCESS, '/changed'), Error, 'changed');
    assertEquals([await on(changed), (await vfs.get(ADMIN_ACCESS, '/changed')).props.tier], [[undefined, 'SMALL'], undefined]);

    const written = await make('written');
    copied = async () => {
      const handle = await vfs.open(ADMIN_ACCESS, '/written', { mode: 'w' });
      await handle.write(enc.encode('OTHER'));
      copied = async () => void await handle.close();
    };
    await assertRejects(() => vfs.moveToDisk(ADMIN_ACCESS, '/written'), Error, 'changed');
    await copied();
    assertEquals(await on(written), [undefined, 'OTHER']);

    // Frozen while its bytes are being copied: the update puts them on the disk tier itself.
    const froze = await make('froze');
    copied = async () => {};
    let update: Promise<unknown> | undefined;
    reading = async () => {
      reading = async () => {};
      update = vfs.update(ADMIN_ACCESS, '/froze', { attrs: { frozen: true } });
      await Promise.race([update, new Promise((resolve) => setTimeout(resolve, 1000))]);
    };
    await vfs.moveToDisk(ADMIN_ACCESS, '/froze').catch(() => {});
    await update;
    assertEquals([await on(froze), (await vfs.get(ADMIN_ACCESS, '/froze')).props.tier], [['SMALL', undefined], 'disk']);

    const deleted = await make('deleted');
    copied = async () => void await vfs.unlink(ADMIN_ACCESS, '/deleted', '/');
    await assertRejects(() => vfs.moveToDisk(ADMIN_ACCESS, '/deleted'), NodeNotFoundError);
    assertEquals(await on(deleted), [undefined, undefined]);

    // The transaction is committed and its answer lost: the node reads the disk tier.
    copied = async () => {};
    const lost = await make('lost');
    const begin = store.beginTransaction;
    store.beginTransaction = async () => {
      store.beginTransaction = begin;
      const tx = await store.beginTransaction();
      const commit = tx.commit;
      tx.commit = async () => {
        tx.commit = commit;
        await tx.commit();
        throw new Error('connection lost');
      };
      return tx;
    };
    await assertRejects(() => vfs.moveToDisk(ADMIN_ACCESS, '/lost'), Error);
    assertEquals([await on(lost), (await vfs.get(ADMIN_ACCESS, '/lost')).props.tier], [['SMALL', 'SMALL'], 'disk']);
    assertEquals(await vfs.moveToDisk(ADMIN_ACCESS, '/lost'), 'disk');
    assertEquals(await on(lost), ['SMALL', undefined]);

    const kept = await make('kept');
    assertEquals(await vfs.moveToDisk(ADMIN_ACCESS, '/kept', { dryRun: true }), 'volatile');
    assertEquals(await on(kept), [undefined, 'SMALL']);
    assertEquals([await vfs.moveToDisk(ADMIN_ACCESS, '/kept'), await vfs.moveToDisk(ADMIN_ACCESS, '/kept')], ['volatile', 'disk']);
    assertEquals(await on(kept), ['SMALL', undefined]);
    await assertRejects(() => vfs.moveToDisk(ADMIN_ACCESS, '/kept', { id: lost }), NodeNotFoundError);
    await assertRejects(() => vfs.moveToDisk({ ...ADMIN_ACCESS, uid: 1000, gid: 1000, admin: false, elevated: false }, '/kept'), NodeAccessDeniedError);
  } finally {
    await vfs.dispose();
    await routerManager.dispose();
    for (const root of [diskRoot, volatileRoot]) await Deno.remove(root, { recursive: true });
  }
};

Deno.test('bytes moved to the disk tier while their file is changed or deleted belong to what is left of it', async () => {
  await moveSteps(new InMemoryStore({}));
});

pgTest('bytes moved to the disk tier while their file is changed or deleted belong to what is left of it (pg)', async () => {
  const { pool, prefix, teardown } = pgTestContext();
  try {
    await moveSteps(new PgStore({ pgPool: pool, name: prefix }));
  } finally {
    await teardown();
  }
});

const stoppedSteps = async (makeStore: () => NodeStore): Promise<void> => {
  const root = await Deno.makeTempDir({ prefix: 'mrx-stopped-' });
  const routerManager = new RouterManager();
  await routerManager.init();
  routerManager.release();
  const start = async (store = makeStore(), router = routerManager) => {
    const vfs = new LocalNodeVFS(store, router, {
      file: new TieredFileRegistry({ disk: new DiskFileRegistry({ rootPath: root }), db: new MemoryBlobRegistry() }),
    });
    await vfs.initialize();
    return vfs;
  };

  try {
    const before = await start();
    await before.create(ADMIN_ACCESS, 'file', '/', 'page', { attrs: { name: 'page', size: 0 } });
    await before.replace(ADMIN_ACCESS, '/page', enc.encode('old text'));
    const { id } = await before.get(ADMIN_ACCESS, '/page');

    const uuid = crypto.randomUUID();
    await Deno.mkdir(`${root}/.ein-replacing`, { recursive: true });
    await Deno.writeTextFile(`${root}/.ein-replacing/.${uuid}.tmp`, 'new text, longer');
    await Deno.writeTextFile(`${root}/.ein-replacing/.${uuid}.to`, JSON.stringify(`../${id.slice(-2)}/${id}`));
    await Deno.writeTextFile(`${root}/${id.slice(-2)}/${id}`, 'new te');

    const kept = async () => (await Array.fromAsync(Deno.readDir(`${root}/.ein-replacing`))).map((entry) => entry.name);

    // A start that cannot write on the node leaves it for the next one
    const failing = makeStore();
    const { updateNode } = failing;
    failing.updateNode = () => Promise.reject(new Error('the database is gone'));
    try {
      const { attrs } = await (await start(failing)).get(ADMIN_ACCESS, '/page');
      assertEquals([attrs.size, await Deno.readTextFile(`${root}/${id.slice(-2)}/${id}`)], [8, 'new text, longer']);
    } finally {
      failing.updateNode = updateNode;
    }
    assertEquals(await kept(), [`.${uuid}.done`]);

    // One that ends while the event is held for the boot has the next one send it again
    const booting = new RouterManager();
    const { attrs: recorded } = await (await start(undefined, booting)).get(ADMIN_ACCESS, '/page');
    await booting.dispose();
    assertEquals([recorded.size, await kept()], [16, [`.${uuid}.done`]]);

    const updated = Promise.withResolvers<{ path: string; changedAttrs: string[] }>();
    routerManager.on(async (routingKey, payload) => {
      if (routingKey === 'system.vfs.file.updated') updated.resolve(payload as { path: string; changedAttrs: string[] });
    });
    const after = await start();
    assertEquals(await kept(), []);
    const { path, changedAttrs } = await updated.promise;
    assertEquals([path, changedAttrs.includes('sha256')], ['/page', true]);
    const { attrs } = await after.get(ADMIN_ACCESS, '/page');
    assertEquals([attrs.size, attrs.sha256], [16, createHash('sha256').update('new text, longer').digest('hex')]);
    const handle = await after.open(ADMIN_ACCESS, '/page', { mode: 'r' });
    assertEquals(await toText(handle.readable), 'new text, longer');
    await handle.close();

    // One in a trash is recorded as well
    const note = () => Deno.writeTextFile(`${root}/.ein-replacing/.${uuid}.done`, JSON.stringify(`../${id.slice(-2)}/${id}`));
    for (const dir of ['/home', '/home/anna', '/home/anna/.trash']) await after.create(ADMIN_ACCESS, 'dir', dirname(dir), basename(dir));
    await after.rename(ADMIN_ACCESS, '/', 'page', '/home/anna/.trash', 'page');
    await Deno.writeTextFile(`${root}/${id.slice(-2)}/${id}`, 'other text');
    await note();
    const trashed = await (await start()).get(ADMIN_ACCESS, '/home/anna/.trash/page');
    assertEquals([trashed.id, trashed.attrs.size, await kept()], [id, 10, []]);

    // New content that could not be recorded once it was in place is recorded by the next start, by a
    // rename or, in a file with another hard link, by a copy
    await after.create(ADMIN_ACCESS, 'file', '/', 'log', { attrs: { name: 'log', size: 0 } });
    const log = (await after.get(ADMIN_ACCESS, '/log')).id;
    for (const [n, linked] of [false, true].entries()) {
      await after.replace(ADMIN_ACCESS, '/log', enc.encode('old text'));
      assertEquals(await kept(), []);
      if (linked) await Deno.link(`${root}/${log.slice(-2)}/${log}`, `${root}/twin`);
      for (
        const [m, write] of [
          (vfs: LocalNodeVFS, text: string) => vfs.replace(ADMIN_ACCESS, '/log', enc.encode(text)),
          (vfs: LocalNodeVFS, text: string) => vfs.rewrite(ADMIN_ACCESS, '/log', () => text),
        ].entries()
      ) {
        const text = `unrecorded ${'.'.repeat(1 + n + 2 * m)}`;
        const store = makeStore();
        const vfs = await start(store);
        const { size } = (await vfs.get(ADMIN_ACCESS, '/log')).attrs;
        const { updateNode } = store;
        store.updateNode = () => Promise.reject(new Error('the database is gone'));
        try {
          await write(vfs, text);
          assertEquals([(await vfs.get(ADMIN_ACCESS, '/log')).attrs.size, (await kept()).length], [size, 1]);
        } finally {
          store.updateNode = updateNode;
        }
        const { attrs } = await (await start()).get(ADMIN_ACCESS, '/log');
        assertEquals([attrs.size, attrs.sha256, await kept()], [text.length, createHash('sha256').update(text).digest('hex'), []]);
      }
    }

    // A file renamed while its new content comes is the one recorded, not the one that has its path by then
    const renaming = async function* () {
      yield enc.encode('for the ');
      await after.rename(ADMIN_ACCESS, '/', 'log', '/', 'moved');
      await after.create(ADMIN_ACCESS, 'file', '/', 'log', { attrs: { name: 'log', size: 0 } });
      yield enc.encode('moved one');
    };
    await after.replace(ADMIN_ACCESS, '/log', ReadableStream.from(renaming()));
    const sizes = await Promise.all(['/moved', '/log'].map(async (path) => (await after.get(ADMIN_ACCESS, path)).attrs.size));
    assertEquals([sizes, await kept()], [[17, 0], []]);

    // Recorded while its event is held for the boot, the note stays until that is over
    const held = new RouterManager();
    await (await start(undefined, held)).replace(ADMIN_ACCESS, '/log', enc.encode('written while it starts'));
    assertEquals((await kept()).length, 1);
    held.release();
    while ((await kept()).length > 0) await new Promise((resolve) => setTimeout(resolve, 5));
    await held.dispose();

    // Of a file deleted since there is nothing to record
    await after.unlink(ADMIN_ACCESS, '/home/anna/.trash/page', '/home/anna/.trash');
    await note();
    await start();
    assertEquals(await kept(), []);
  } finally {
    await routerManager.dispose();
    await Deno.remove(root, { recursive: true });
  }
};

Deno.test('new content a stop kept from its node is recorded from the tier it was put on, and the file is lost no more', async () => {
  const [diskRoot, volatileRoot] = [await Deno.makeTempDir({ prefix: 'mrx-told-' }), await Deno.makeTempDir({ prefix: 'mrx-told-' })];
  const [store, routerManager] = [new InMemoryStore({}), new RouterManager()];
  await routerManager.init();
  routerManager.release();
  const disk = new DiskFileRegistry({ rootPath: diskRoot });
  const start = async () => {
    const vfs = new LocalNodeVFS(store, routerManager, {
      file: new TieredFileRegistry({
        disk: new DiskFileRegistry({ rootPath: diskRoot }),
        volatile: new DiskFileRegistry({ rootPath: volatileRoot }),
        db: new MemoryBlobRegistry(),
      }),
    });
    await vfs.initialize();
    return vfs;
  };
  const read = async (vfs: LocalNodeVFS, path: string) => {
    const handle = await vfs.open(ADMIN_ACCESS, path, { mode: 'r' });
    const text = await toText(handle.readable);
    await handle.close();
    return text;
  };

  try {
    const vfs = await start();
    await vfs.create(ADMIN_ACCESS, 'file', '/', 'boat.jpg', { attrs: { size: 0 } });
    const { id: sourceId } = await vfs.get(ADMIN_ACCESS, '/boat.jpg');
    const make = async (name: string, attrs: Record<string, unknown>) => {
      await vfs.create(ADMIN_ACCESS, 'file', '/', name, { attrs: { sourceId, ...attrs } });
      return (await vfs.get(ADMIN_ACCESS, `/${name}`)).id;
    };
    // A node that leads to the volatile tier, with its bytes on the disk tier and a file with none, or no file, there
    const [empty, none] = [await make('empty.raw', { size: 3 }), await make('none.raw', { size: 3 })];
    for (const id of [empty, none]) await disk.replace(id, enc.encode('new content'), {});
    await Deno.mkdir(`${volatileRoot}/${none.slice(-2)}`, { recursive: true });
    await Deno.remove(`${volatileRoot}/${none.slice(-2)}/${none}`).catch(() => {});
    await Deno.mkdir(`${volatileRoot}/${empty.slice(-2)}`, { recursive: true });
    await Deno.writeTextFile(`${volatileRoot}/${empty.slice(-2)}/${empty}`, '');
    const lost = await make('lost.avif', { size: 0, lostAt: '2026-01-01T00:00:00.000Z', lostSize: 4 });
    await new DiskFileRegistry({ rootPath: volatileRoot }).replace(lost, enc.encode('made again'), {});
    // Content written on the volatile tier since a note on the disk tier was left, and recorded
    const since = await make('since.avif', { size: 0 });
    await disk.replace(since, enc.encode('an older one'), {});
    await vfs.replace(ADMIN_ACCESS, '/since.avif', enc.encode('newest'));
    const appended = await make('appended.avif', { size: 0 });
    await disk.replace(appended, enc.encode('an older one'), {});
    const handle = await vfs.open(ADMIN_ACCESS, '/appended.avif', { mode: 'a' });
    await handle.write(enc.encode('a line'));
    await handle.close();

    const next = await start();
    for (
      const [name, text] of [['appended.avif', 'a line'], ['empty.raw', 'new content'], ['none.raw', 'new content'], ['lost.avif', 'made again'], ['since.avif', 'newest']]
    ) {
      const { attrs } = await next.get(ADMIN_ACCESS, `/${name}`);
      assertEquals([name, attrs.size, attrs.lostAt ?? undefined, attrs.lostSize ?? undefined, await read(next, `/${name}`)], [name, text.length, undefined, undefined, text]);
    }
    for (const root of [diskRoot, volatileRoot]) assertEquals(await Array.fromAsync(Deno.readDir(`${root}/.ein-replacing`)), []);
  } finally {
    await routerManager.dispose();
    for (const root of [diskRoot, volatileRoot]) await Deno.remove(root, { recursive: true });
  }
});

Deno.test('a file whose new content a stop cut short is whole after the next start, and its node says so', async () => {
  const store = new InMemoryStore({});
  await stoppedSteps(() => store);
});

pgTest('a file whose new content a stop cut short is whole after the next start, and its node says so (pg)', async () => {
  const { pool, prefix, teardown } = pgTestContext();
  try {
    await stoppedSteps(() => new PgStore({ pgPool: pool, name: prefix }));
  } finally {
    await teardown();
  }
});

pgTest('new content of a file in the database a stop kept from its node is recorded by the next start (pg)', async () => {
  const { pool, prefix, teardown } = pgTestContext();
  const diskRoot = await Deno.makeTempDir({ prefix: 'mrx-db-' });
  const routerManager = new RouterManager();
  await routerManager.init();
  routerManager.release();
  const start = async (router = routerManager) => {
    const store = new PgStore({ pgPool: pool, name: prefix });
    const vfs = new LocalNodeVFS(store, router, {
      file: new TieredFileRegistry({ disk: new DiskFileRegistry({ rootPath: diskRoot }), db: new PgBlobRegistry({ pool, prefix }) }),
    });
    await vfs.initialize();
    return { vfs, store };
  };
  const notes = async () => (await pool.query(`SELECT node_id FROM ${prefix}_blobs_unrecorded`)).rows.map(({ node_id }) => node_id);

  try {
    const { vfs } = await start();
    await vfs.create(ADMIN_ACCESS, 'file', '/', 'note.md', { props: { tier: 'db' }, attrs: { size: 0 } });
    const { id } = await vfs.get(ADMIN_ACCESS, '/note.md');
    for (
      const [write, text] of [
        [(vfs: LocalNodeVFS, text: string) => vfs.replace(ADMIN_ACCESS, '/note.md', enc.encode(text)), 'replaced'],
        [(vfs: LocalNodeVFS, text: string) => vfs.rewrite(ADMIN_ACCESS, '/note.md', () => text), 'rewritten'],
      ] as const
    ) {
      await write(vfs, 'the old text');
      assertEquals(await notes(), []);
      const { vfs: stopped, store } = await start();
      store.updateNode = () => Promise.reject(new Error('the database is gone'));
      await write(stopped, text);
      assertEquals([(await vfs.get(ADMIN_ACCESS, '/note.md')).attrs.size, await notes()], [12, [id]]);

      // Until the event of it is out, a stop has the next start tell it again
      const held = new RouterManager();
      const { vfs: next } = await start(held);
      const { attrs } = await next.get(ADMIN_ACCESS, '/note.md');
      assertEquals([attrs.size, attrs.sha256, await notes()], [text.length, createHash('sha256').update(text).digest('hex'), [id]]);
      held.release();
      while ((await notes()).length > 0) await new Promise((resolve) => setTimeout(resolve, 5));
      await held.dispose();
    }

    // The note of content that came during the boot is not removed with the one the boot found
    const { vfs: stopped, store } = await start();
    store.updateNode = () => Promise.reject(new Error('the database is gone'));
    await stopped.replace(ADMIN_ACCESS, '/note.md', enc.encode('first'));
    const held = new RouterManager();
    const { vfs: booting, store: bootStore } = await start(held);
    bootStore.updateNode = () => Promise.reject(new Error('the database is gone'));
    await booting.replace(ADMIN_ACCESS, '/note.md', enc.encode('while it starts'));
    held.release();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assertEquals(await notes(), [id]);
    await held.dispose();
    const { vfs: last } = await start();
    assertEquals([(await last.get(ADMIN_ACCESS, '/note.md')).attrs.size, await notes()], [15, []]);

    // A deleted file takes its note along
    await stopped.replace(ADMIN_ACCESS, '/note.md', enc.encode('gone soon'));
    assertEquals(await notes(), [id]);
    await last.unlink(ADMIN_ACCESS, '/note.md', '/');
    assertEquals(await notes(), []);
  } finally {
    await routerManager.dispose();
    await Deno.remove(diskRoot, { recursive: true });
    await teardown();
  }
});
