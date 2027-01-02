/**
 * End-to-end tiered storage: drives a real LocalNodeVFS whose file registry
 * fans out to two distinct on-disk roots (safe + volatile) and a memory db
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
import type { FileRegistryIf } from '../../registries/file/types.ts';
import type { FileTier } from '../../registries/file/tier.ts';
import { InMemoryStore } from '../../stores/memory/index.ts';
import { PgStore } from '../../stores/pg/index.ts';
import { pgTest, pgTestContext } from '../../testing/gates.ts';
import {
  LocalNodeVFS,
  NodeAccessDeniedError,
  NodeBytesHeldError,
  NodeFrozenError,
  NodeInvalidOperationError,
  NodeNotFoundError,
  type NodeStore,
  NodeTierImmutableError,
} from '../mod.ts';

const enc = new TextEncoder();

Deno.test('tiered storage routes bytes to the physical tier root', async (t) => {
  const safeRoot = await Deno.makeTempDir({ prefix: 'mrx-disk-' });
  const volatileRoot = await Deno.makeTempDir({ prefix: 'mrx-vol-' });

  const routerManager = new RouterManager();
  await routerManager.init();
  routerManager.release();

  const vfs = new LocalNodeVFS(new InMemoryStore({}), routerManager, {
    file: new TieredFileRegistry({
      safe: new DiskFileRegistry({ rootPath: safeRoot }),
      volatile: new DiskFileRegistry({ rootPath: volatileRoot }),
      db: new MemoryBlobRegistry(),
    }),
  });
  await vfs.initialize();

  const write = async (name: string, attrs: Record<string, unknown>, body: string): Promise<string> => {
    // tier is an immutable node prop; split it out of the attrs bag.
    const { tier, ...rest } = attrs as { tier?: FileTier } & Record<string, unknown>;
    await vfs.create(ADMIN_ACCESS, 'file', dirname(`/${name}`), basename(name), { props: tier ? { tier } : undefined, attrs: rest });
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
    await t.step('original (no sourceId) -> safe root', async () => {
      origId = await write('orig.jpg', { name: 'orig.jpg', mimetype: 'image/jpeg', size: 0 }, 'ORIGINAL');
      assert(await onDisk(safeRoot, origId), 'original bytes on safe root');
      assert(!(await onDisk(volatileRoot, origId)), 'original not on volatile root');
      assertStringIncludes((await vfs.stat(ADMIN_ACCESS, '/orig.jpg')).path as string, safeRoot);
    });

    await t.step('rendition (sourceId, not frozen) -> volatile root', async () => {
      thumbId = await write('thumb.webp', { name: 'thumb.webp', mimetype: 'image/webp', size: 0, sourceId: origId }, 'THUMB');
      assert(await onDisk(volatileRoot, thumbId), 'rendition bytes on volatile root');
      assert(!(await onDisk(safeRoot, thumbId)), 'rendition not on safe root');
      assertStringIncludes((await vfs.stat(ADMIN_ACCESS, '/thumb.webp')).path as string, volatileRoot);
    });

    await t.step('a file made in /etc is in the database, unless it says otherwise or is made from another or frozen', async () => {
      await vfs.create(ADMIN_ACCESS, 'directory', '/', 'etc');
      await write('etc/settings', { name: 'settings', mimetype: 'text/plain', size: 0 }, 'SETTINGS');
      await write('etc/kept', { name: 'kept', mimetype: 'text/plain', size: 0, tier: 'safe' }, 'KEPT');
      await write('etc/thumb', { name: 'thumb', mimetype: 'image/webp', size: 0, sourceId: origId }, 'THUMB');
      await write('etcetera', { name: 'etcetera', mimetype: 'text/plain', size: 0 }, 'OTHER');
      const tierAt = async (path: string) => (await vfs.get(ADMIN_ACCESS, path)).props.tier;
      assertEquals([await tierAt('/etc/settings'), await tierAt('/etc/kept'), await tierAt('/etc/thumb'), await tierAt('/etcetera')], ['db', 'safe', undefined, undefined]);
      assertEquals(await readBack('etc/settings'), 'SETTINGS');

      await vfs.copy(ADMIN_ACCESS, '/etc/settings', '/', 'copied-out');
      await vfs.copy(ADMIN_ACCESS, '/etcetera', '/etc', 'copied-in');
      assertEquals([await tierAt('/copied-out'), await tierAt('/etc/copied-in')], [undefined, 'db']);
    });

    await t.step('db-tier file -> neither disk root (PostgreSQL LOB / memory)', async () => {
      dbId = await write('note.md', { name: 'note.md', mimetype: 'text/markdown', size: 0, tier: 'db' }, 'NOTE');
      assert(!(await onDisk(safeRoot, dbId)), 'db file not on safe root');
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
        () => vfs.update(ADMIN_ACCESS, '/note.md', { props: { tier: 'safe' } }),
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
      assertEquals([await onDisk(volatileRoot, small.id), await onDisk(safeRoot, small.id)], [true, false]);
      for (const { id } of [raw, mine]) assertEquals([await onDisk(volatileRoot, id), await onDisk(safeRoot, id)], [false, true]);
      assertEquals([await readBack('copied/boat.jpg/boat.raw'), await readBack('mine.avif')], ['RAW BYTES', 'SMALL']);
      assertEquals(raw.attrs.frozen, true);

      // What is on the safe tier stays there in a copy of the copy, and so does a rendition beside its file.
      await vfs.update(ADMIN_ACCESS, '/copied/boat.jpg/boat.raw', { attrs: { frozen: null } });
      await vfs.copy(ADMIN_ACCESS, '/copied/boat.jpg/small.avif', '/copied', 'beside.avif');
      await vfs.copy(ADMIN_ACCESS, '/copied', '/', 'again', { recursive: true });
      for (const [name, body] of [['boat.jpg/boat.raw', 'RAW BYTES'], ['beside.avif', 'SMALL']]) {
        assert(await onDisk(safeRoot, (await vfs.get(ADMIN_ACCESS, `/again/${name}`)).id), name);
        assertEquals(await readBack(`again/${name}`), body);
      }
    });

    /** What each tier's folder has for a file, and the tier its node says. */
    const where = async (path: string) => {
      const { id, props } = await vfs.get(ADMIN_ACCESS, path);
      const [safe, volatile] = await Promise.all([safeRoot, volatileRoot].map((root) => Deno.readTextFile(`${root}/${id.slice(-2)}/${id}`).catch(() => undefined)));
      return { tier: props.tier, safe, volatile };
    };

    await t.step('a version whose mark is lifted is read, copied and written on the safe tier', async () => {
      const raw = '/album/boat.jpg/boat.raw';
      const { id } = await vfs.get(ADMIN_ACCESS, raw);
      await vfs.update(ADMIN_ACCESS, raw, { attrs: { frozen: null } });
      assertEquals([await where(raw), await readBack(raw.slice(1))], [{ tier: 'safe', safe: 'RAW BYTES', volatile: undefined }, 'RAW BYTES']);
      assertEquals((await vfs.statMany(ADMIN_ACCESS, [id])).get(id)?.status, 'fulfilled');
      await vfs.copy(ADMIN_ACCESS, raw, '/', 'lifted.raw');
      assertEquals(await readBack('lifted.raw'), 'RAW BYTES');
      await vfs.replace(ADMIN_ACCESS, raw, enc.encode('NEW BYTES'));
      await vfs.update(ADMIN_ACCESS, raw, { attrs: { frozen: true } });
      assertEquals([await where(raw), await readBack(raw.slice(1))], [{ tier: 'safe', safe: 'NEW BYTES', volatile: undefined }, 'NEW BYTES']);
    });

    await t.step('a file whose attrs would have it looked for on another tier goes to the safe tier', async () => {
      for (
        const [name, sourceId, change] of [['froze.avif', origId, { frozen: true }], ['own.avif', origId, { sourceId: null }], ['made.jpg', undefined, {
          sourceId: origId,
        }]] as const
      ) {
        await write(name, { mimetype: 'image/avif', ...(sourceId ? { sourceId } : {}) }, 'SMALL');
        await vfs.update(ADMIN_ACCESS, `/${name}`, { attrs: change as Record<string, unknown> });
        assertEquals([await where(`/${name}`), await readBack(name)], [{ tier: 'safe', safe: 'SMALL', volatile: undefined }, 'SMALL'], name);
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
      assertEquals([settled.every(({ status }) => status === 'fulfilled'), await tiers()], [true, ['safe', 'safe', undefined, undefined]]);
      await vfs.updateEach(ADMIN_ACCESS, refs.map((ref) => ({ ref, attrs: { sourceId: null } })));
      assertEquals(await tiers(), ['safe', 'safe', 'safe', undefined]);
      for (const name of names) {
        assertEquals([await readBack(name), await where(`/${name}`)], [name, { tier: name === 'many-4.jpg' ? undefined : 'safe', safe: name, volatile: undefined }]);
      }
    });

    await t.step('a version an earlier release lifted the mark of is read and copied from the safe tier', async () => {
      const { id } = await vfs.create(ADMIN_ACCESS, 'file', '/', 'earlier.raw', { attrs: { mimetype: 'image/x-raw', sourceId: origId, size: 9 } });
      await Deno.mkdir(`${safeRoot}/${id.slice(-2)}`, { recursive: true });
      await Deno.writeTextFile(`${safeRoot}/${id.slice(-2)}/${id}`, 'RAW BYTES');
      assertEquals([(await vfs.statMany(ADMIN_ACCESS, [id])).get(id)?.status, await readBack('earlier.raw')], ['rejected', 'RAW BYTES']);
      assertEquals([(await vfs.stat(ADMIN_ACCESS, '/earlier.raw')).size, (await vfs.statX(ADMIN_ACCESS, '/earlier.raw')).size], [9, 9]);
      await vfs.copy(ADMIN_ACCESS, '/earlier.raw', '/', 'earlier-copy.raw');
      assertEquals(await readBack('earlier-copy.raw'), 'RAW BYTES');
      // Copied with its file it stays with the originals, and so does what is written to it.
      await write('photo.jpg', { mimetype: 'image/jpeg' }, 'PHOTO');
      const photo = (await vfs.get(ADMIN_ACCESS, '/photo.jpg')).id;
      const lifted = await vfs.create(ADMIN_ACCESS, 'file', '/photo.jpg', 'photo.raw', { attrs: { mimetype: 'image/x-raw', sourceId: photo, size: 9 } });
      await Deno.mkdir(`${safeRoot}/${lifted.id.slice(-2)}`, { recursive: true });
      await Deno.writeTextFile(`${safeRoot}/${lifted.id.slice(-2)}/${lifted.id}`, 'RAW BYTES');
      await vfs.copy(ADMIN_ACCESS, '/photo.jpg', '/', 'photo-copy.jpg', { recursive: true });
      assertEquals(await where('/photo-copy.jpg/photo.raw'), { tier: 'safe', safe: 'RAW BYTES', volatile: undefined });
      const handle = await vfs.open(ADMIN_ACCESS, '/photo.jpg/photo.raw', { mode: 'a' });
      await handle.write(enc.encode('+MORE'));
      await handle.close();
      assertEquals(await readBack('photo.jpg/photo.raw'), 'RAW BYTES+MORE');
      await vfs.replace(ADMIN_ACCESS, '/photo.jpg/photo.raw', enc.encode('NEW'));
      assertEquals([(await where('/photo.jpg/photo.raw')).safe, await readBack('photo.jpg/photo.raw')], ['NEW', 'NEW']);

      await vfs.update(ADMIN_ACCESS, '/earlier.raw', { attrs: { frozen: true } });
      assertEquals([await where('/earlier.raw'), await readBack('earlier.raw')], [{ tier: 'safe', safe: 'RAW BYTES', volatile: undefined }, 'RAW BYTES']);
    });

    await t.step('deleting a rendition frees the volatile root', async () => {
      await vfs.unlink(ADMIN_ACCESS, '/thumb.webp', '/');
      assert(!(await onDisk(volatileRoot, thumbId)), 'rendition bytes removed from volatile root');
    });
  } finally {
    await vfs.dispose();
    await routerManager.dispose();
    await Deno.remove(safeRoot, { recursive: true });
    await Deno.remove(volatileRoot, { recursive: true });
  }
});

const moveSteps = async (store: NodeStore): Promise<void> => {
  const safeRoot = await Deno.makeTempDir({ prefix: 'mrx-disk-' });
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
  let arriving = async () => {};
  let locating = async () => {};
  let looking = async () => {};
  class Safe extends DiskFileRegistry {
    // As on a disk of its own, which a file is copied to
    override link = () => Promise.resolve(false);
    override async replace(...[id, content, opts]: Parameters<DiskFileRegistry['replace']>) {
      if (!(content instanceof ReadableStream)) return await super.replace(id, content, opts);
      // Once all of it is read, and before it is put in place
      return await super.replace(id, content.pipeThrough(new TransformStream({ flush: () => arriving() })), opts);
    }
  }
  class Tiers extends TieredFileRegistry {
    override async statVolatile(...args: Parameters<TieredFileRegistry['statVolatile']>) {
      await looking();
      return await super.statVolatile(...args);
    }
    override async locate(...args: Parameters<TieredFileRegistry['locate']>) {
      await locating();
      return await super.locate(...args);
    }
    override async copyToSafe(...args: Parameters<TieredFileRegistry['copyToSafe']>) {
      const stat = await super.copyToSafe(...args);
      await copied();
      return stat;
    }
  }
  const vfs = new LocalNodeVFS(store, routerManager, {
    file: new Tiers({ safe: new Safe({ rootPath: safeRoot }), volatile: new Volatile({ rootPath: volatileRoot }) }),
  });
  await vfs.initialize();
  const make = async (name: string) => {
    await vfs.create(ADMIN_ACCESS, 'file', '/', name, { attrs: { mimetype: 'image/avif', sourceId: 'elsewhere' } });
    await vfs.replace(ADMIN_ACCESS, `/${name}`, enc.encode('SMALL'));
    return (await vfs.get(ADMIN_ACCESS, `/${name}`)).id;
  };
  const on = async (id: string) => await Promise.all([safeRoot, volatileRoot].map((root) => Deno.readTextFile(`${root}/${id.slice(-2)}/${id}`).catch(() => undefined)));

  try {
    const changed = await make('changed');
    copied = async () => void await vfs.update(ADMIN_ACCESS, '/changed', { attrs: { size: 7 } });
    await assertRejects(() => vfs.moveToSafe(ADMIN_ACCESS, '/changed'), Error, 'changed');
    assertEquals([await on(changed), (await vfs.get(ADMIN_ACCESS, '/changed')).props.tier], [[undefined, 'SMALL'], undefined]);

    const written = await make('written');
    copied = async () => {
      const handle = await vfs.open(ADMIN_ACCESS, '/written', { mode: 'w' });
      await handle.write(enc.encode('OTHER'));
      copied = async () => void await handle.close();
    };
    await assertRejects(() => vfs.moveToSafe(ADMIN_ACCESS, '/written'), NodeBytesHeldError, 'being written');
    await copied();
    assertEquals(await on(written), [undefined, 'OTHER']);

    // Held for a program that writes the file on the disk itself, before the move and during it
    copied = async () => {};
    const held = await make('held');
    const before = await vfs.holdForWriting(ADMIN_ACCESS, '/held');
    assertEquals(before.path, (await vfs.stat(ADMIN_ACCESS, '/held')).path);
    await assertRejects(() => vfs.moveToSafe(ADMIN_ACCESS, '/held'), NodeBytesHeldError, 'being written');
    await before.release();
    let during: Awaited<ReturnType<typeof vfs.holdForWriting>> | undefined;
    copied = async () => void (during = await vfs.holdForWriting(ADMIN_ACCESS, '/held'));
    await assertRejects(() => vfs.moveToSafe(ADMIN_ACCESS, '/held'), NodeBytesHeldError, 'being written');
    await during!.release();
    assertEquals(await on(held), [undefined, 'SMALL']);

    // Frozen while its bytes are being copied: the update puts them on the safe tier itself.
    const froze = await make('froze');
    copied = async () => {};
    let update: Promise<unknown> | undefined;
    reading = async () => {
      reading = async () => {};
      update = vfs.update(ADMIN_ACCESS, '/froze', { attrs: { frozen: true } });
      await Promise.race([update, new Promise((resolve) => setTimeout(resolve, 1000))]);
    };
    await vfs.moveToSafe(ADMIN_ACCESS, '/froze').catch(() => {});
    await update;
    assertEquals([await on(froze), (await vfs.get(ADMIN_ACCESS, '/froze')).props.tier], [['SMALL', undefined], 'safe']);

    // Who read the node before the file came to the safe tier, or is to write it as it comes, writes it there
    copied = async () => {};
    const append = async (path: string) => {
      const handle = await vfs.open(ADMIN_ACCESS, path, { mode: 'a' });
      await handle.write(enc.encode('+'));
      await handle.close();
    };
    const writers = {
      append,
      replace: (path: string) => vfs.replace(ADMIN_ACCESS, path, enc.encode('SMALL+')),
      rewrite: (path: string) => vfs.rewrite(ADMIN_ACCESS, path, (text) => `${text}+`),
      hold: async (path: string) => {
        const hold = await vfs.holdForWriting(ADMIN_ACCESS, path);
        await Deno.writeTextFile(hold.path!, 'SMALL+');
        await hold.release();
      },
    };
    const movers = {
      move: (path: string) => vfs.moveToSafe(ADMIN_ACCESS, path),
      own: (path: string) => vfs.update(ADMIN_ACCESS, path, { attrs: { sourceId: null } }),
      freeze: (path: string) => vfs.update(ADMIN_ACCESS, path, { attrs: { frozen: true } }),
    };
    for (const [how, mover] of Object.entries(movers)) {
      for (const [by, writer] of Object.entries(writers)) {
        for (const when of ['before', 'during']) {
          // These take turns with a move, from before they read the node
          if (when === 'before' && how === 'move' && ['replace', 'rewrite'].includes(by)) continue;
          const name = `${how}-${by}-${when}`;
          const id = await make(name);
          const settle = async (writing: Promise<unknown>) => {
            if (how === 'freeze') await assertRejects(() => writing, NodeFrozenError, undefined, name);
            else await writing;
          };
          if (when === 'before') {
            const { getNode } = store;
            store.getNode = (async (...args: Parameters<typeof getNode>) => {
              const node = await getNode.apply(store, args);
              if (args[0] === id) {
                store.getNode = getNode;
                await mover(`/${name}`);
              }
              return node;
            }) as typeof getNode;
            await settle(writer(`/${name}`));
          } else {
            const { beginTransaction } = store;
            let writing: Promise<unknown> | undefined;
            store.beginTransaction = async () => {
              store.beginTransaction = beginTransaction;
              const tx = await store.beginTransaction();
              const { commit } = tx;
              tx.commit = async () => {
                tx.commit = commit;
                writing = writer(`/${name}`);
                writing.catch(() => {});
                // Long enough to have written, did it not wait
                await new Promise((resolve) => setTimeout(resolve, 50));
                await commit.call(tx);
              };
              return tx;
            };
            await mover(`/${name}`);
            await settle(writing!);
          }
          assertEquals([await on(id), (await vfs.get(ADMIN_ACCESS, `/${name}`)).props.tier], [[how === 'freeze' ? 'SMALL' : 'SMALL+', undefined], 'safe'], name);
        }
      }
    }

    // An update puts the file on the safe tier, and it is written there, while a move still has a copy on its way there
    for (const to of ['moveToSafe', 'moveToTier'] as const) {
      for (const attrs of [{ sourceId: null }, { frozen: true }] as Record<string, unknown>[]) {
        const path = `/late-${to}-${Object.keys(attrs)[0]}`;
        const id = await make(path.slice(1));
        let moving: Promise<unknown> | undefined;
        let writing: Promise<unknown> | undefined;
        arriving = async () => {
          // In the update's copy: the move finds the bytes where they are, and has its turn to copy them next
          arriving = async () => {
            arriving = async () => {};
            await updating;
            if ('frozen' in attrs) await vfs.update(ADMIN_ACCESS, path, { attrs: { frozen: null } });
            writing = append(path);
            await new Promise((resolve) => setTimeout(resolve, 50));
          };
          moving = to === 'moveToSafe' ? vfs.moveToSafe(ADMIN_ACCESS, path) : vfs.moveToTier(ADMIN_ACCESS, path, 'safe');
          moving.catch(() => {});
          await new Promise((resolve) => setTimeout(resolve, 50));
        };
        const updating = vfs.update(ADMIN_ACCESS, path, { attrs });
        await updating;
        await assertRejects(() => moving!, Error, undefined, path);
        await writing;
        assertEquals([await on(id), (await vfs.get(ADMIN_ACCESS, path)).attrs.size], [['SMALL+', undefined], 6], path);
      }
    }

    // Written on the safe tier, which its node leads to, as a move finds its bytes on the volatile one
    for (const isRecorded of [true, false]) {
      const path = `/left-${isRecorded}`;
      await vfs.create(ADMIN_ACCESS, 'file', '/', path.slice(1), { ...(isRecorded ? { props: { tier: 'safe' } } : {}), attrs: { mimetype: 'image/avif' } });
      await vfs.replace(ADMIN_ACCESS, path, enc.encode('SMALL'));
      const { id } = await vfs.get(ADMIN_ACCESS, path);
      await Deno.mkdir(`${volatileRoot}/${id.slice(-2)}`, { recursive: true });
      await Deno.writeTextFile(`${volatileRoot}/${id.slice(-2)}/${id}`, 'SMALL');
      if (!isRecorded) await Deno.remove(`${safeRoot}/${id.slice(-2)}/${id}`);
      let writing: Promise<unknown> | undefined;
      locating = async () => {
        locating = async () => {};
        writing = (async () => {
          const handle = await vfs.open(ADMIN_ACCESS, path, { mode: 'w' });
          await handle.write(enc.encode('NEWER'));
          await handle.close();
        })();
        await new Promise((resolve) => setTimeout(resolve, 50));
      };
      await vfs.moveToSafe(ADMIN_ACCESS, path).catch((error) => assertEquals(error instanceof NodeBytesHeldError, true, String(error)));
      await writing;
      assertEquals([(await on(id))[0], (await vfs.get(ADMIN_ACCESS, path)).attrs.size], ['NEWER', 5], path);
    }

    // Written there by who has done so once a move has read its node
    await vfs.create(ADMIN_ACCESS, 'file', '/', 'closing', { props: { tier: 'safe' }, attrs: { mimetype: 'image/avif' } });
    await vfs.replace(ADMIN_ACCESS, '/closing', enc.encode('SMALL'));
    const { id: closing } = await vfs.get(ADMIN_ACCESS, '/closing');
    await Deno.mkdir(`${volatileRoot}/${closing.slice(-2)}`, { recursive: true });
    await Deno.writeTextFile(`${volatileRoot}/${closing.slice(-2)}/${closing}`, 'SMALL');
    const open = await vfs.open(ADMIN_ACCESS, '/closing', { mode: 'w' });
    await open.write(enc.encode('NEWER TEXT'));
    looking = async () => {
      looking = async () => {};
      await open.close();
    };
    await assertRejects(() => vfs.moveToSafe(ADMIN_ACCESS, '/closing'), NodeBytesHeldError, 'being written');
    assertEquals((await on(closing))[0], 'NEWER TEXT');

    // Frozen on the safe tier before a move's copy comes there, it is read-only all the same
    for (const to of ['moveToSafe', 'moveToTier'] as const) {
      const path = `/mode-${to}`;
      const id = await make(path.slice(1));
      let moving: Promise<unknown> | undefined;
      arriving = async () => {
        arriving = async () => {
          arriving = async () => {};
          await updating;
        };
        moving = to === 'moveToSafe' ? vfs.moveToSafe(ADMIN_ACCESS, path) : vfs.moveToTier(ADMIN_ACCESS, path, 'safe');
        moving.catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 50));
      };
      const updating = vfs.update(ADMIN_ACCESS, path, { attrs: { frozen: true } });
      await updating;
      await assertRejects(() => moving!, Error, undefined, path);
      assertEquals((await Deno.stat(`${safeRoot}/${id.slice(-2)}/${id}`)).mode! & 0o222, 0, path);
    }

    // Not while it is written on the volatile tier
    const busy = await make('busy');
    const writing = await vfs.open(ADMIN_ACCESS, '/busy', { mode: 'a' });
    for (const attrs of [{ frozen: true }, { sourceId: null }]) {
      await assertRejects(() => vfs.update(ADMIN_ACCESS, '/busy', { attrs }), NodeBytesHeldError, 'being written');
    }
    const [settled] = await vfs.updateMany(ADMIN_ACCESS, ['/busy'], { attrs: { frozen: true } });
    assertEquals(settled.status, 'rejected');
    await writing.write(enc.encode('+'));
    await writing.close();
    assertEquals(await on(busy), [undefined, 'SMALL+']);
    await vfs.update(ADMIN_ACCESS, '/busy', { attrs: { sourceId: null } });
    await append('/busy');
    assertEquals(await on(busy), ['SMALL++', undefined]);

    // What is being written on the safe tier stays there, though it has no content yet
    await vfs.create(ADMIN_ACCESS, 'file', '/', 'fresh', { attrs: { mimetype: 'image/avif' } });
    const first = await vfs.open(ADMIN_ACCESS, '/fresh', { mode: 'w' });
    const { id: fresh } = await vfs.update(ADMIN_ACCESS, '/fresh', { attrs: { sourceId: 'elsewhere' } });
    await first.write(enc.encode('SMALL'));
    await first.close();
    assertEquals([await on(fresh), (await vfs.get(ADMIN_ACCESS, '/fresh')).props.tier], [['SMALL', undefined], 'safe']);

    const deleted = await make('deleted');
    copied = async () => void await vfs.unlink(ADMIN_ACCESS, '/deleted', '/');
    await assertRejects(() => vfs.moveToSafe(ADMIN_ACCESS, '/deleted'), NodeNotFoundError);
    assertEquals(await on(deleted), [undefined, undefined]);

    // The transaction is committed and its answer lost: the node reads the safe tier.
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
    await assertRejects(() => vfs.moveToSafe(ADMIN_ACCESS, '/lost'), Error);
    assertEquals([await on(lost), (await vfs.get(ADMIN_ACCESS, '/lost')).props.tier], [['SMALL', 'SMALL'], 'safe']);
    assertEquals(await vfs.moveToSafe(ADMIN_ACCESS, '/lost'), 'safe');
    assertEquals(await on(lost), ['SMALL', undefined]);

    const kept = await make('kept');
    assertEquals(await vfs.moveToSafe(ADMIN_ACCESS, '/kept', { dryRun: true }), 'volatile');
    assertEquals(await on(kept), [undefined, 'SMALL']);
    assertEquals([await vfs.moveToSafe(ADMIN_ACCESS, '/kept'), await vfs.moveToSafe(ADMIN_ACCESS, '/kept')], ['volatile', 'safe']);
    assertEquals(await on(kept), ['SMALL', undefined]);
    await assertRejects(() => vfs.moveToSafe(ADMIN_ACCESS, '/kept', { id: lost }), NodeNotFoundError);
    await assertRejects(() => vfs.moveToSafe({ ...ADMIN_ACCESS, uid: 1000, gid: 1000, admin: false, elevated: false }, '/kept'), NodeAccessDeniedError);
  } finally {
    await vfs.dispose();
    await routerManager.dispose();
    for (const root of [safeRoot, volatileRoot]) await Deno.remove(root, { recursive: true });
  }
};

Deno.test('bytes moved to the safe tier while their file is changed or deleted belong to what is left of it', async () => {
  await moveSteps(new InMemoryStore({}));
});

pgTest('bytes moved to the safe tier while their file is changed or deleted belong to what is left of it (pg)', async () => {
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
      file: new TieredFileRegistry({ safe: new DiskFileRegistry({ rootPath: root }), db: new MemoryBlobRegistry() }),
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
  const [safeRoot, volatileRoot] = [await Deno.makeTempDir({ prefix: 'mrx-told-' }), await Deno.makeTempDir({ prefix: 'mrx-told-' })];
  const [store, routerManager] = [new InMemoryStore({}), new RouterManager()];
  await routerManager.init();
  routerManager.release();
  const safe = new DiskFileRegistry({ rootPath: safeRoot });
  const start = async () => {
    const vfs = new LocalNodeVFS(store, routerManager, {
      file: new TieredFileRegistry({
        safe: new DiskFileRegistry({ rootPath: safeRoot }),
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
    // A node that leads to the volatile tier, with its bytes on the safe tier and a file with none, or no file, there
    const [empty, none] = [await make('empty.raw', { size: 3 }), await make('none.raw', { size: 3 })];
    for (const id of [empty, none]) await safe.replace(id, enc.encode('new content'), {});
    await Deno.mkdir(`${volatileRoot}/${none.slice(-2)}`, { recursive: true });
    await Deno.remove(`${volatileRoot}/${none.slice(-2)}/${none}`).catch(() => {});
    await Deno.mkdir(`${volatileRoot}/${empty.slice(-2)}`, { recursive: true });
    await Deno.writeTextFile(`${volatileRoot}/${empty.slice(-2)}/${empty}`, '');
    const lost = await make('lost.avif', { size: 0, lostAt: '2026-01-01T00:00:00.000Z', lostSize: 4 });
    await new DiskFileRegistry({ rootPath: volatileRoot }).replace(lost, enc.encode('made again'), {});
    // Content written on the volatile tier since a note on the safe tier was left, and recorded
    const since = await make('since.avif', { size: 0 });
    await safe.replace(since, enc.encode('an older one'), {});
    await vfs.replace(ADMIN_ACCESS, '/since.avif', enc.encode('newest'));
    const appended = await make('appended.avif', { size: 0 });
    await safe.replace(appended, enc.encode('an older one'), {});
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
    for (const root of [safeRoot, volatileRoot]) assertEquals(await Array.fromAsync(Deno.readDir(`${root}/.ein-replacing`)), []);
  } finally {
    await routerManager.dispose();
    for (const root of [safeRoot, volatileRoot]) await Deno.remove(root, { recursive: true });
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
  const safeRoot = await Deno.makeTempDir({ prefix: 'mrx-db-' });
  const routerManager = new RouterManager();
  await routerManager.init();
  routerManager.release();
  const start = async (router = routerManager) => {
    const store = new PgStore({ pgPool: pool, name: prefix });
    const vfs = new LocalNodeVFS(store, router, {
      file: new TieredFileRegistry({ safe: new DiskFileRegistry({ rootPath: safeRoot }), db: new PgBlobRegistry({ pool, prefix }) }),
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
    await Deno.remove(safeRoot, { recursive: true });
    await teardown();
  }
});

/** What a stop, or a write that fails, leaves of files open for writing, and what the next start makes of it. */
const openWriteSteps = async (
  tier: 'safe' | 'db',
  makeStore: () => NodeStore,
  makeDb: () => FileRegistryIf,
  db?: Pick<ReturnType<typeof pgTestContext>, 'pool' | 'prefix'>,
): Promise<void> => {
  const { pool, prefix } = db ?? {};
  const dbNotes = async () => (await pool!.query(`SELECT 1 FROM ${prefix}_blobs_unrecorded`)).rows.length;
  const root = await Deno.makeTempDir({ prefix: 'mrx-open-' });
  const routerManager = new RouterManager();
  await routerManager.init();
  routerManager.release();
  const start = async (router = routerManager) => {
    const store = makeStore();
    const vfs = new LocalNodeVFS(store, router, { file: new TieredFileRegistry({ safe: new DiskFileRegistry({ rootPath: root }), db: makeDb() }) });
    await vfs.initialize();
    return { vfs, store };
  };
  const notes = async () => tier === 'db' ? await dbNotes() : (await Array.fromAsync(Deno.readDir(`${root}/.ein-replacing`)).catch(() => [])).length;
  const recorded = async (vfs: LocalNodeVFS, path: string) => {
    const { size, sha256 } = (await vfs.get(ADMIN_ACCESS, path)).attrs;
    return [size, sha256];
  };
  const of = (text: string) => [text.length, createHash('sha256').update(text).digest('hex')];

  try {
    const { vfs } = await start();
    const make = async (name: string, text: string) => {
      await vfs.create(ADMIN_ACCESS, 'file', '/', name, { props: { tier }, attrs: { name, size: 0 } });
      if (text) await vfs.replace(ADMIN_ACCESS, `/${name}`, enc.encode(text));
    };

    // Stopped with the file emptied, partly written, overwritten in place, appended to, or new
    for (
      const [name, before, mode, text, after] of [
        ['emptied', 'the old text', 'w', '', ''],
        ['partly', 'the old text', 'w', 'the n', 'the n'],
        ['inplace', 'the old text', 'r+', 'THE', 'THE old text'],
        ['grown', 'the old text', 'a', ', more', 'the old text, more'],
        ['new', '', 'w', 'the n', 'the n'],
      ] as const
    ) {
      await make(name, before);
      assertEquals([name, await notes()], [name, 0]);
      const handle = await vfs.open(ADMIN_ACCESS, `/${name}`, { mode });
      if (text) await handle.write(enc.encode(text));
      assertEquals([name, await notes(), (await vfs.get(ADMIN_ACCESS, `/${name}`)).attrs.size], [name, 1, before.length]);

      const { vfs: next } = await start();
      assertEquals([name, ...await recorded(next, `/${name}`), await notes()], [name, ...of(after), 0]);
      await handle.close();
    }

    // Closed, but not recorded
    const { vfs: failing, store } = await start();
    const { updateNode } = store;
    store.updateNode = () => Promise.reject(new Error('the database is gone'));
    try {
      const handle = await failing.open(ADMIN_ACCESS, '/partly', { mode: 'w' });
      await handle.write(enc.encode('unrecorded'));
      await handle.close();
    } finally {
      store.updateNode = updateNode;
    }
    assertEquals([await notes(), (await vfs.get(ADMIN_ACCESS, '/partly')).attrs.size], [1, 5]);

    // One that opens it and writes nothing leaves the note, or records what it stood for
    await (await failing.open(ADMIN_ACCESS, '/partly', { mode: 'a' })).close();
    if (tier === 'db') {
      assertEquals([...await recorded(vfs, '/partly'), await notes()], [...of('unrecorded'), 0]);
      await vfs.update(ADMIN_ACCESS, '/partly', { attrs: { size: 5 } });
      await pool!.query(`INSERT INTO ${prefix}_blobs_unrecorded SELECT node_id, 'left' FROM ${prefix}_blobs WHERE node_id = $1`, [
        (await vfs.get(ADMIN_ACCESS, '/partly')).id,
      ]);
    }
    assertEquals(await notes(), 1);

    // Recorded by a start that ends before the event of it is out, and by one that does not
    const held = new RouterManager();
    assertEquals([...await recorded((await start(held)).vfs, '/partly'), await notes()], [...of('unrecorded'), 1]);
    await held.dispose();
    await start();
    assertEquals(await notes(), 0);

    // Opened and closed, or deleted while it is open, a file leaves no note
    await (await vfs.open(ADMIN_ACCESS, '/partly', { mode: 'a' })).close();
    assertEquals([...await recorded(vfs, '/partly'), await notes()], [...of('unrecorded'), 0]);
    if (tier === 'safe') {
      const handle = await vfs.open(ADMIN_ACCESS, '/partly', { mode: 'w' });
      await handle.write(enc.encode('gone soon'));
      await vfs.unlink(ADMIN_ACCESS, '/partly', '/');
      await handle.close();
      assertEquals(await notes(), 0);
    }

    // Of writes at the same time, whichever ends last, the node says what the file holds
    const content = async (path: string) => {
      const handle = await vfs.open(ADMIN_ACCESS, path, { mode: 'r' });
      const text = await toText(handle.readable);
      await handle.close();
      return text;
    };
    const replace = (text: string) => vfs.replace(ADMIN_ACCESS, '/new', enc.encode(text));
    for (
      const [name, write] of Object.entries({
        'a replace while it is open': async () => {
          const handle = await vfs.open(ADMIN_ACCESS, '/new', { mode: 'w' });
          await handle.write(enc.encode('through the handle'));
          await replace('put in place');
          await handle.close();
        },
        'a rewrite while it is open, and a sync after it': async () => {
          const handle = await vfs.open(ADMIN_ACCESS, '/new', { mode: 'w' });
          await handle.write(enc.encode('handle'));
          await vfs.rewrite(ADMIN_ACCESS, '/new', () => 'a longer rewritten text');
          await handle.write(enc.encode('!'));
          await handle.sync();
          await handle.close();
        },
        'an open while content comes for a replace': async () => {
          const coming = async function* () {
            yield enc.encode('content ');
            const handle = await vfs.open(ADMIN_ACCESS, '/new', { mode: 'w' });
            await handle.write(enc.encode('through the handle'));
            await handle.close();
            yield enc.encode('that came');
          };
          await vfs.replace(ADMIN_ACCESS, '/new', ReadableStream.from(coming()));
        },
        'two handles': async () => {
          const [one, two] = [await vfs.open(ADMIN_ACCESS, '/new', { mode: 'w' }), await vfs.open(ADMIN_ACCESS, '/new', { mode: 'w' })];
          await one.write(enc.encode('a longer text'));
          await two.write(enc.encode('short'));
          await two.close();
          await one.close();
        },
      })
    ) {
      // On the db tier an open from within a replace waits for its transaction
      if (tier === 'db' && name.startsWith('an open while')) continue;
      await replace('before');
      await write();
      assertEquals([name, ...await recorded(vfs, '/new'), await notes()], [name, ...of(await content('/new')), 0]);
    }

    // Notes do not pile up while one handle stays open, which has the content that came meanwhile keep its hash
    const idle = await vfs.open(ADMIN_ACCESS, '/new', { mode: 'a' });
    for (const text of ['one', 'the second', 'three']) {
      await replace(text);
      const handle = await vfs.open(ADMIN_ACCESS, '/new', { mode: 'w' });
      await handle.write(enc.encode(text));
      await handle.close();
      assertEquals([...await recorded(vfs, '/new'), await notes()], [...of(text), 1]);
    }
    await idle.close();
    assertEquals([...await recorded(vfs, '/new'), await notes()], [...of('three'), 0]);

    // A note that cannot be removed does not take the one of the content put in after it along
    if (tier === 'db') {
      const handle = await vfs.open(ADMIN_ACCESS, '/new', { mode: 'r+' });
      const { query } = pool!;
      let failed = 0;
      pool!.query = ((...args: Parameters<typeof query>) => {
        if (String(args[0]).startsWith('DELETE') && failed++ === 0) return Promise.reject(new Error('the connection is lost'));
        return query.apply(pool, args);
      }) as typeof query;
      try {
        await replace('put in meanwhile');
      } finally {
        pool!.query = query;
      }
      await handle.close();
      assertEquals([failed > 0, ...await recorded(vfs, '/new'), await notes()], [true, ...of('put in meanwhile'), 0]);
    }

    // Another store on the same folder leaves the note of a file it has no node of
    if (tier === 'safe') {
      const handle = await vfs.open(ADMIN_ACCESS, '/new', { mode: 'a' });
      const other = new LocalNodeVFS(new InMemoryStore({}), routerManager, { file: new DiskFileRegistry({ rootPath: root }) });
      await other.initialize();
      assertEquals(await notes(), 1);
      await handle.close();
    }

    // A file too large to read during a boot is recorded after it
    if (tier === 'safe') {
      const large = await vfs.open(ADMIN_ACCESS, '/new', { mode: 'w' });
      const { id } = await vfs.get(ADMIN_ACCESS, '/new');
      await Deno.truncate(`${root}/${id.slice(-2)}/${id}`, 65 * 1024 * 1024);
      const booting = new RouterManager();
      const { vfs: next } = await start(booting);
      assertEquals([(await next.get(ADMIN_ACCESS, '/new')).attrs.size, await notes()], [5, 1]);
      booting.release();
      while (await notes() > 0) await new Promise((resolve) => setTimeout(resolve, 5));
      assertEquals((await next.get(ADMIN_ACCESS, '/new')).attrs.size, 65 * 1024 * 1024);
      await booting.dispose();
      await large.close();
    }

    // Whoever hears of a write may write the same file before that write returns
    let heard = 0;
    const subscription = await vfs.subscribe(() => ADMIN_ACCESS, async (event) => {
      if (event.path !== '/new' || event.type !== 'updated' || heard++ > 0) return;
      const handle = await vfs.open(ADMIN_ACCESS, '/new', { mode: 'w' });
      await handle.write(enc.encode('by the handler'));
      await handle.close();
    });
    const handle = await vfs.open(ADMIN_ACCESS, '/new', { mode: 'w' });
    await handle.write(enc.encode('heard of'));
    await handle.close();
    await subscription.unsubscribe();
    assertEquals([...await recorded(vfs, '/new'), await notes()], [...of('by the handler'), 0]);
  } finally {
    await routerManager.dispose();
    await Deno.remove(root, { recursive: true });
  }
};

Deno.test('a file whose write through an open handle a stop cut short has its node say what it holds after the next start', async () => {
  const store = new InMemoryStore({});
  await openWriteSteps('safe', () => store, () => new MemoryBlobRegistry());
});

for (const tier of ['safe', 'db'] as const) {
  pgTest(`a file whose write through an open handle a stop cut short has its node say what it holds after the next start (pg, ${tier})`, async () => {
    const { pool, prefix, teardown } = pgTestContext();
    try {
      await openWriteSteps(tier, () => new PgStore({ pgPool: pool, name: prefix }), () => new PgBlobRegistry({ pool, prefix }), { pool, prefix });
    } finally {
      await teardown();
    }
  });
}
