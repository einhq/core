/**
 * Moving a file's bytes to another storage tier: between every two tiers, while the file is read,
 * written, changed or deleted, and with a stop at each step, after which the file reads as it was and its
 * bytes are on one tier alone.
 */

import { assertEquals, assertRejects, assertStringIncludes } from '@std/assert';
import { toText } from '@std/streams/to-text';
import type { Pool } from 'pg';
import { ADMIN_ACCESS } from '../../lib/access/mod.ts';
import { RouterManager } from '../../managers/router/mod.ts';
import { type BlobRegistryIf, MemoryBlobRegistry, PgBlobRegistry } from '../../registries/blob/mod.ts';
import { DiskFileRegistry, TieredFileRegistry } from '../../registries/file/mod.ts';
import type { FileTier } from '../../registries/file/tier.ts';
import type { FileRegistryIf } from '../../registries/file/types.ts';
import { InMemoryStore } from '../../stores/memory/index.ts';
import { PgStore } from '../../stores/pg/index.ts';
import { pgTest, pgTestContext } from '../../testing/gates.ts';
import { LocalNodeVFS, NodeAccessDeniedError, NodeBytesHeldError, NodeFrozenError, NodeNotFoundError, type NodeStore, type TierMove } from '../mod.ts';

const enc = new TextEncoder();
const TIERS: FileTier[] = ['safe', 'volatile', 'db'];
const PAIRS = TIERS.flatMap((from) => TIERS.filter((to) => to !== from).map((to) => [from, to] as const));
const WRITTEN = '2020-02-03T04:05:06.000Z';
const never = () => new Promise<never>(() => {});

/** The moments of a move a test takes part in, each once. */
type Hooks = { copying?: () => Promise<void>; copied?: () => Promise<void>; leaving?: () => Promise<void> };

/** A disk registry as on a filesystem of its own, which no file of another has a further name on. */
class ApartRegistry extends DiskFileRegistry {
  override link = () => Promise.resolve(false);
}

const setup = async (makeStore: () => NodeStore, makeBlobs: () => BlobRegistryIf, apart: boolean) => {
  const [diskRoot, volatileRoot] = [await Deno.makeTempDir({ prefix: 'mrx-disk-' }), await Deno.makeTempDir({ prefix: 'mrx-vol-' })];
  const routerManager = new RouterManager();
  await routerManager.init();
  routerManager.release();
  /** The attrs each published update changed, by name. */
  const published: string[][] = [];
  routerManager.on((routingKey, payload) => {
    if (routingKey === 'system.vfs.file.updated') published.push((payload as { changedAttrs: string[] }).changedAttrs);
    return Promise.resolve();
  });
  const hooks: Hooks = {};
  const at = async (name: keyof Hooks) => {
    const hook = hooks[name];
    delete hooks[name];
    await hook?.();
  };
  class Tiers extends TieredFileRegistry {
    override async copyTo(...args: Parameters<TieredFileRegistry['copyTo']>) {
      await at('copying');
      const stat = await super.copyTo(...args);
      await at('copied');
      return stat;
    }
    override retireOn(...args: Parameters<TieredFileRegistry['retireOn']>) {
      if (!hooks.leaving) return super.retireOn(...args);
      return { isRead: false, gone: at('leaving').then(() => super.retireOn(...args).gone) };
    }
  }
  const Disk = apart ? ApartRegistry : DiskFileRegistry;
  const blobs = makeBlobs();
  const all: LocalNodeVFS[] = [];
  const start = async (store = makeStore()) => {
    const backends: Record<FileTier, FileRegistryIf> = {
      safe: new Disk({ rootPath: diskRoot }),
      volatile: new Disk({ rootPath: volatileRoot }),
      db: blobs instanceof MemoryBlobRegistry ? blobs : makeBlobs(),
    };
    const vfs = new LocalNodeVFS(store, routerManager, { file: new Tiers(backends) });
    await vfs.initialize();
    all.push(vfs);
    return vfs;
  };
  /** The text each tier has for a file, undefined where it has none. */
  const on = async (id: string) => {
    const root = (path: string) => Deno.readTextFile(`${path}/${id.slice(-2)}/${id}`).catch(() => undefined);
    const db = async () => {
      try {
        const handle = await blobs.open(id, {}, 'r');
        return await toText(handle.readable).finally(() => handle.close());
      } catch (error) {
        // It may be removed while it is read here
        if (await blobs.exists(id)) throw error;
        return undefined;
      }
    };
    return { safe: await root(diskRoot), volatile: await root(volatileRoot), db: await db() };
  };
  const only = (tier: FileTier, text: string) => ({ safe: undefined, volatile: undefined, db: undefined, [tier]: text });
  const make = async (vfs: LocalNodeVFS, name: string, tier: FileTier, text = 'CONTENT', attrs: Record<string, unknown> = {}) => {
    await vfs.create(ADMIN_ACCESS, 'file', '/', name, { props: { tier }, attrs: { mimetype: 'text/plain', size: 0 } });
    await vfs.replace(ADMIN_ACCESS, `/${name}`, enc.encode(text));
    await vfs.update(ADMIN_ACCESS, `/${name}`, { attrs: { writtenAt: WRITTEN, ...attrs } });
    return (await vfs.get(ADMIN_ACCESS, `/${name}`)).id;
  };
  const read = async (vfs: LocalNodeVFS, path: string) => {
    const handle = await vfs.open(ADMIN_ACCESS, path, { mode: 'r' });
    try {
      return await toText(handle.readable);
    } finally {
      await handle.close();
    }
  };
  /** Without those whose process is as if gone: a stop waits for what they never finish. */
  const teardown = async (gone: LocalNodeVFS[] = []) => {
    for (const vfs of all.filter((each) => !gone.includes(each))) await vfs.dispose();
    await routerManager.dispose();
    for (const root of [diskRoot, volatileRoot]) await Deno.remove(root, { recursive: true });
  };
  return { hooks, published, start, on, only, make, read, teardown, diskRoot, volatileRoot };
};

const moveSteps = async (makeStore: () => NodeStore, makeBlobs: () => BlobRegistryIf, apart: boolean): Promise<void> => {
  const { hooks, published, start, on, only, make, read, teardown, diskRoot } = await setup(makeStore, makeBlobs, apart);
  const store = makeStore();
  const vfs = await start(store);
  const move = (path: string, to: FileTier, opts = {}) => vfs.moveToTier(ADMIN_ACCESS, path, to, opts);
  const pathOf = async (path: string) => (await vfs.stat(ADMIN_ACCESS, path)).path as string;

  try {
    for (const [from, to] of PAIRS) {
      const path = `/${from}-${to}`;
      const id = await make(vfs, path.slice(1), from, 'CONTENT', { frozen: true });
      const before = await vfs.get(ADMIN_ACCESS, path);
      assertEquals(await move(path, to, { dryRun: true }), { from, size: 7, outcome: 'moved' });
      assertEquals([await on(id), (await vfs.get(ADMIN_ACCESS, path)).props.tier], [only(from, 'CONTENT'), from]);

      const seen: string[] = [];
      const following = await vfs.subscribe(() => ADMIN_ACCESS, ({ type }) => void seen.push(type));
      assertEquals(await move(path, to), { from, size: 7, outcome: 'moved' });
      await following.unsubscribe();
      assertEquals(seen, ['updated']);

      const after = await vfs.get(ADMIN_ACCESS, path);
      assertEquals([after.id, after.attrs, after.props.modtime, after.props.tier], [id, before.attrs, before.props.modtime, to]);
      assertEquals([await on(id), await read(vfs, path)], [only(to, 'CONTENT'), 'CONTENT']);
      if (to !== 'db') {
        const info = await Deno.stat(await pathOf(path));
        assertEquals(info.mode! & 0o222, 0, 'a frozen file has no write bits');
        if (from === 'db') assertEquals(info.mtime?.toISOString(), WRITTEN);
      }
      assertEquals((await move(path, to)).outcome, 'there');

      // No pipeline is told: of the updates published before the next one, none is of no attrs
      const mark = `${from}${to}`;
      await vfs.update(ADMIN_ACCESS, path, { attrs: { [mark]: 1 } });
      while (!published.some((names) => names.includes(mark))) await new Promise((resolve) => setTimeout(resolve, 5));
      assertEquals(published.filter((names) => names.length === 0), []);
    }
    if (store.auditing) {
      const [record] = await vfs.audit(ADMIN_ACCESS, { nodeId: (await vfs.get(ADMIN_ACCESS, '/safe-db')).id, until: Date.now() + 1, limit: 50 }).then((records) =>
        records.filter(({ props }) => props?.tier)
      );
      assertEquals([record.op, record.props], ['update', { tier: { from: 'safe', to: 'db' } }]);
    }

    // An empty file, and one that was never written
    const empty = await make(vfs, 'empty', 'safe', '');
    assertEquals([(await move('/empty', 'db')).outcome, await on(empty)], ['moved', only('db', '')]);
    await vfs.create(ADMIN_ACCESS, 'file', '/', 'unwritten', { attrs: { mimetype: 'text/plain' } });
    await move('/unwritten', 'db');
    await vfs.replace(ADMIN_ACCESS, '/unwritten', enc.encode('NOW'));
    assertEquals(await on((await vfs.get(ADMIN_ACCESS, '/unwritten')).id), only('db', 'NOW'));

    for (const [from, to] of PAIRS) {
      const name = `busy-${from}-${to}`;
      const path = `/${name}`;
      const id = await make(vfs, name, from);

      // Being written, before the move and during it
      const writer = await vfs.open(ADMIN_ACCESS, path, { mode: 'a' });
      await assertRejects(() => move(path, to), NodeBytesHeldError, 'being written');
      await writer.write(enc.encode('+'));
      await writer.close();
      let late: Awaited<ReturnType<typeof vfs.open>> | undefined;
      hooks.copied = async () => void (late = await vfs.open(ADMIN_ACCESS, path, { mode: 'a' }));
      await assertRejects(() => move(path, to), NodeBytesHeldError, 'being written');
      await late!.write(enc.encode('+'));
      await late!.close();
      assertEquals(await on(id), only(from, 'CONTENT++'));
      hooks.copied = async () => {
        const quick = await vfs.open(ADMIN_ACCESS, path, { mode: 'w' });
        await quick.write(enc.encode('REWRITTEN'));
        await quick.close();
      };
      await assertRejects(() => move(path, to), NodeBytesHeldError, 'changed');
      assertEquals([await on(id), await read(vfs, path)], [only(from, 'REWRITTEN'), 'REWRITTEN']);

      // Held for a program that writes the file on the disk itself, before the move and during it
      const hold = await vfs.holdForWriting(ADMIN_ACCESS, path);
      const other = await vfs.holdForWriting(ADMIN_ACCESS, path);
      assertEquals(hold.path, from === 'db' ? undefined : await pathOf(path));
      await assertRejects(() => move(path, to), NodeBytesHeldError, 'being written');
      await hold.release();
      await hold.release();
      await assertRejects(() => move(path, to, { dryRun: true }), NodeBytesHeldError, 'being written');
      await other.release();
      let held: Awaited<ReturnType<typeof vfs.holdForWriting>> | undefined;
      hooks.copied = async () => void (held = await vfs.holdForWriting(ADMIN_ACCESS, path));
      await assertRejects(() => move(path, to), NodeBytesHeldError, 'being written');
      await held!.release();
      assertEquals(await on(id), only(from, 'REWRITTEN'));

      // Who has it open goes on reading it where it was, and where it is once it is opened again
      const reader = await vfs.open(ADMIN_ACCESS, path, { mode: 'r' });
      assertEquals(new TextDecoder().decode(await reader.read(3)), 'REW');
      await move(path, to);
      assertEquals([new TextDecoder().decode(await reader.read(20)), await read(vfs, path)], ['RITTEN', 'REWRITTEN']);
      if (from !== 'db') assertEquals([await reader.size(), (await reader.stat()).size], [9, 9]);
      await reader.close();
      while ((await on(id))[from] !== undefined) await new Promise((resolve) => setTimeout(resolve, 5));

      // Who read the node before a move, and opens the file after it, has it where it is by then
      const { getNode } = store;
      const movedMeanwhile = (tier: FileTier) => {
        store.getNode = (async (...args: Parameters<typeof getNode>) => {
          const node = await getNode.apply(store, args);
          if (args[0] === id) {
            store.getNode = getNode;
            while (await move(path, tier).then(() => false, (error) => error instanceof NodeBytesHeldError)) await new Promise((resolve) => setTimeout(resolve, 5));
          }
          return node;
        }) as typeof getNode;
      };
      movedMeanwhile(from);
      assertEquals(await read(vfs, path), 'REWRITTEN');
      movedMeanwhile(to);
      assertEquals((await vfs.statX(ADMIN_ACCESS, path)).size, 9);
      movedMeanwhile(from);
      const stale = await vfs.open(ADMIN_ACCESS, path, { mode: 'a' });
      await stale.write(enc.encode('!'));
      await stale.close();
      assertEquals([await on(id), await read(vfs, path)], [only(from, 'REWRITTEN!'), 'REWRITTEN!']);
      movedMeanwhile(to);
      const afterwards = await vfs.holdForWriting(ADMIN_ACCESS, path);
      assertEquals([afterwards.path, await on(id)], [to === 'db' ? undefined : await pathOf(path), only(to, 'REWRITTEN!')]);
      await afterwards.release();
      await move(path, from);

      hooks.copied = async () => void await vfs.unlink(ADMIN_ACCESS, path, '/');
      await assertRejects(() => move(path, to), NodeNotFoundError);
      assertEquals(await on(id), { safe: undefined, volatile: undefined, db: undefined });
    }

    // A version core up to 0.3.14 lifted the mark of: its node leads to the volatile tier, and its bytes are on the safe tier
    const lifted = await vfs.create(ADMIN_ACCESS, 'file', '/', 'lifted', { attrs: { mimetype: 'text/plain', sourceId: 'elsewhere', size: 7 } });
    await new DiskFileRegistry({ rootPath: diskRoot }).replace(lifted.id, enc.encode('CONTENT'), {});
    let appending: Awaited<ReturnType<typeof vfs.open>> | undefined;
    hooks.copied = async () => void (appending = await vfs.open(ADMIN_ACCESS, '/lifted', { mode: 'a' }));
    await assertRejects(() => move('/lifted', 'volatile'), NodeBytesHeldError, 'being written');
    await appending!.write(enc.encode('+'));
    await appending!.close();
    // What is recorded of it touches the tier its node leads to, where that leaves an empty file
    assertEquals([await on(lifted.id), await read(vfs, '/lifted')], [{ ...only('safe', 'CONTENT+'), volatile: '' }, 'CONTENT+']);
    await move('/lifted', 'volatile');
    assertEquals([await on(lifted.id), await read(vfs, '/lifted')], [only('volatile', 'CONTENT+'), 'CONTENT+']);

    // One whose node names another tier than has its bytes is moved there first
    const astray = await vfs.create(ADMIN_ACCESS, 'file', '/', 'astray', { props: { tier: 'volatile' }, attrs: { mimetype: 'text/plain', size: 7 } });
    await new DiskFileRegistry({ rootPath: diskRoot }).replace(astray.id, enc.encode('CONTENT'), {});
    await assertRejects(() => move('/astray', 'volatile'), Error, 'move it to the safe tier first');
    assertEquals((await move('/astray', 'safe')).outcome, 'recorded');
    await move('/astray', 'volatile');
    assertEquals([await on(astray.id), await read(vfs, '/astray')], [only('volatile', 'CONTENT'), 'CONTENT']);

    // Deleted during its move while someone reads it: nobody waits for the reader
    const gone = await make(vfs, 'gone', 'db');
    const open = await vfs.open(ADMIN_ACCESS, '/gone', { mode: 'r' });
    hooks.copied = async () => void await vfs.unlink(ADMIN_ACCESS, '/gone', '/');
    await assertRejects(() => move('/gone', 'safe'), NodeNotFoundError);
    await open.close();
    assertEquals(await on(gone), { safe: undefined, volatile: undefined, db: undefined });

    // Shared bytes, and other bytes in the way
    const shared = await make(vfs, 'shared', 'safe');
    await Deno.link(await pathOf('/shared'), `${diskRoot}/album`);
    await assertRejects(() => move('/shared', 'db'), NodeBytesHeldError, '1 other name');
    await move('/shared', 'db', { shared: true });
    assertEquals([await on(shared), await Deno.readTextFile(`${diskRoot}/album`)], [only('db', 'CONTENT'), 'CONTENT']);
    const outside = await make(vfs, 'outside', 'safe');
    const stored = await pathOf('/outside');
    await Deno.rename(stored, `${diskRoot}/elsewhere`);
    await Deno.symlink(`${diskRoot}/elsewhere`, stored);
    await assertRejects(() => move('/outside', 'volatile'), NodeBytesHeldError, 'kept elsewhere');
    await move('/outside', 'volatile', { shared: true });
    assertEquals([await on(outside), await Deno.readTextFile(`${diskRoot}/elsewhere`)], [only('volatile', 'CONTENT'), 'CONTENT']);

    const taken = await make(vfs, 'taken', 'volatile');
    await Deno.mkdir(`${diskRoot}/${taken.slice(-2)}`, { recursive: true });
    await Deno.writeTextFile(`${diskRoot}/${taken.slice(-2)}/${taken}`, 'ANOTHER');
    await assertRejects(() => move('/taken', 'safe'), Error, 'other bytes');
    assertEquals(await on(taken), { safe: 'ANOTHER', volatile: 'CONTENT', db: undefined });

    const wrong = await make(vfs, 'wrong', 'safe');
    await Deno.writeTextFile(await pathOf('/wrong'), 'CONTEXT');
    await assertRejects(() => move('/wrong', 'db'), Error, 'not the ones its node has the hash of');
    assertEquals([await on(wrong), (await vfs.get(ADMIN_ACCESS, '/wrong')).props.tier], [only('safe', 'CONTEXT'), 'safe']);

    const stopped = await make(vfs, 'stopped', 'safe');
    await assertRejects(() => move('/stopped', 'db', { signal: AbortSignal.abort(new Error('stopped')) }), Error, 'stopped');
    assertEquals(await on(stopped), only('safe', 'CONTENT'));
    await assertRejects(() => vfs.moveToTier({ ...ADMIN_ACCESS, uid: 1000, gid: 1000, admin: false, elevated: false }, '/stopped', 'db'), NodeAccessDeniedError);
    assertEquals(await store.pendingTierMoves?.() ?? [], []);

    // Held only for who may write it, and not when it is frozen; refused, it is free to be moved
    const visitor = { ...ADMIN_ACCESS, uid: 1000, gid: 1000, admin: false, elevated: false };
    await vfs.update(ADMIN_ACCESS, '/stopped', { props: { mode: 0o644 } });
    await assertRejects(() => vfs.holdForWriting(visitor, '/stopped'), NodeAccessDeniedError);
    await vfs.update(ADMIN_ACCESS, '/stopped', { attrs: { frozen: true } });
    await assertRejects(() => vfs.holdForWriting(ADMIN_ACCESS, '/stopped'), NodeFrozenError);
    await assertRejects(() => vfs.holdForWriting(ADMIN_ACCESS, '/nowhere'), NodeNotFoundError);
    assertEquals((await move('/stopped', 'db')).outcome, 'moved');
  } finally {
    await teardown();
  }
};

Deno.test('a file moved to another tier keeps its content, and is never read or written where it was', async () => {
  const store = new InMemoryStore({ audit: true });
  await moveSteps(() => store, () => new MemoryBlobRegistry(), true);
});

/** Runs `steps` on tables of its own, with what makes a store and a db tier on them. */
const onPg = async (steps: (makeStore: () => NodeStore, makeBlobs: () => BlobRegistryIf) => Promise<void>): Promise<void> => {
  const { pool, prefix, teardown }: { pool: Pool; prefix: string; teardown: () => Promise<void> } = pgTestContext();
  try {
    await steps(() => new PgStore({ pgPool: pool, name: prefix }), () => new PgBlobRegistry({ pool, prefix }));
  } finally {
    await teardown();
  }
};

pgTest('a file moved to another tier keeps its content, and is never read or written where it was (pg)', async () => {
  await onPg((makeStore, makeBlobs) => moveSteps(makeStore, makeBlobs, true));
});

pgTest('a move between two folders of one filesystem leaves no more behind (pg)', async () => {
  await onPg(async (makeStore, makeBlobs) => {
    const { start, on, only, make, teardown } = await setup(makeStore, makeBlobs, false);
    try {
      const vfs = await start();
      const id = await make(vfs, 'boat', 'safe');
      const { ino } = await Deno.stat((await vfs.stat(ADMIN_ACCESS, '/boat')).path as string);
      await vfs.moveToTier(ADMIN_ACCESS, '/boat', 'volatile');
      assertEquals(await on(id), only('volatile', 'CONTENT'));
      assertEquals((await Deno.stat((await vfs.stat(ADMIN_ACCESS, '/boat')).path as string)).ino, ino, 'renamed, not copied');
    } finally {
      await teardown();
    }
  });
});

pgTest('a move stopped at any step leaves the file whole, and the next start its bytes on one tier', async () => {
  await onPg(async (makeStore, makeBlobs) => {
    for (const apart of [true, false]) {
      const { hooks, start, on, only, make, read, teardown, diskRoot } = await setup(makeStore, makeBlobs, apart);
      const store = makeStore();
      const vfs = await start(store);
      try {
        /** Ends the move of `path` at a step: what runs of it after that is as if its process were gone. */
        const stop = async (path: string, to: FileTier, step: 'copying' | 'copied' | 'commit' | 'answer' | 'leaving') => {
          if (step === 'commit' || step === 'answer') {
            const begin = store.beginTransaction;
            store.beginTransaction = async () => {
              store.beginTransaction = begin;
              const tx = await store.beginTransaction();
              const commit = tx.commit;
              tx.commit = async () => {
                tx.commit = commit;
                if (step === 'answer') await tx.commit();
                throw new Error('the process is gone');
              };
              return tx;
            };
            await assertRejects(() => vfs.moveToTier(ADMIN_ACCESS, path, to));
            return;
          }
          const reached = Promise.withResolvers<void>();
          hooks[step] = async () => {
            reached.resolve();
            await never();
          };
          void vfs.moveToTier(ADMIN_ACCESS, path, to);
          await reached.promise;
        };

        for (const [from, to] of PAIRS) {
          for (const step of ['copying', 'copied', 'commit', 'answer', 'leaving'] as const) {
            const name = `${step}-${from}-${to}-${apart}`;
            const id = await make(vfs, name, from);
            await stop(`/${name}`, to, step);
            assertEquals((await store.pendingTierMoves!()).map((move: TierMove) => move), [{ id, from, to }], name);

            const next = await start();
            const named = step === 'answer' || step === 'leaving' ? to : from;
            assertEquals([(await next.get(ADMIN_ACCESS, `/${name}`)).props.tier, await read(next, `/${name}`)], [named, 'CONTENT'], name);
            assertEquals([await on(id), await store.pendingTierMoves!()], [only(named, 'CONTENT'), []], name);
          }
        }

        // The bytes a node names are gone: what is on the other tier may be all there is, and stays
        const id = await make(vfs, `kept-${apart}`, 'safe');
        await stop(`/kept-${apart}`, 'db', 'copied');
        await Deno.remove((await vfs.stat(ADMIN_ACCESS, `/kept-${apart}`)).path as string);
        const next = await start();
        assertEquals([await on(id), (await store.pendingTierMoves!()).length], [only('db', 'CONTENT'), 1]);
        // A node that is gone takes all of them along
        await next.unlink(ADMIN_ACCESS, `/kept-${apart}`, '/');
        await start();
        assertEquals([await on(id), await store.pendingTierMoves!()], [{ safe: undefined, volatile: undefined, db: undefined }, []]);

        // One whose answer was lost is settled by asking for it again
        const again = await make(vfs, `again-${apart}`, 'safe');
        await stop(`/again-${apart}`, 'db', 'answer');
        assertEquals((await vfs.moveToTier(ADMIN_ACCESS, `/again-${apart}`, 'db')).outcome, 'there');
        assertEquals([await on(again), await store.pendingTierMoves!()], [only('db', 'CONTENT'), []]);

        // Until one is settled the file is written and read where its node says, whatever is on the other tier
        for (const [from, to, step] of [['safe', 'volatile', 'answer'], ['volatile', 'safe', 'commit'], ['safe', 'volatile', 'leaving']] as const) {
          const name = `written-${from}-${step}-${apart}`;
          const written = await make(vfs, name, from);
          if (step === 'leaving') {
            hooks.leaving = () => Promise.reject(new Error('not removed'));
            assertEquals((await vfs.moveToTier(ADMIN_ACCESS, `/${name}`, to)).outcome, 'moved');
          } else {
            await stop(`/${name}`, to, step);
          }
          const one = await vfs.open(ADMIN_ACCESS, `/${name}`, { mode: 'a' });
          await one.write(enc.encode('-one'));
          assertEquals(await read(vfs, `/${name}`), 'CONTENT-one', name);
          // Stopped before that is recorded
          const following = await start();
          assertEquals(await read(following, `/${name}`), 'CONTENT-one', name);
          const last = await start();
          assertEquals([await read(last, `/${name}`), await on(written)], ['CONTENT-one', only('volatile', 'CONTENT-one')], name);
          assertEquals(await store.pendingTierMoves!(), [], name);
        }

        // A file without a tier on its node, whose first tier lost it after the copy was made
        const lifted = await vfs.create(ADMIN_ACCESS, 'file', '/', `lifted-${apart}`, { attrs: { mimetype: 'text/plain', sourceId: 'elsewhere', size: 7 } });
        await new DiskFileRegistry({ rootPath: diskRoot }).replace(lifted.id, enc.encode('CONTENT'), {});
        await stop(`/lifted-${apart}`, 'volatile', 'copied');
        await Deno.remove(`${diskRoot}/${lifted.id.slice(-2)}/${lifted.id}`);
        assertEquals(await read(await start(), `/lifted-${apart}`), 'CONTENT');
        await store.clearTierMoves!([lifted.id]);

        // Nor does that wait for who still reads it where it was
        const reading = await make(vfs, `reading-${apart}`, 'db');
        const handle = await vfs.open(ADMIN_ACCESS, `/reading-${apart}`, { mode: 'r' });
        await stop(`/reading-${apart}`, 'safe', 'answer');
        await assertRejects(() => vfs.moveToTier(ADMIN_ACCESS, `/reading-${apart}`, 'safe'), NodeBytesHeldError, 'still being read');
        await vfs.update(ADMIN_ACCESS, `/reading-${apart}`, { attrs: { title: 'Boat' } });
        assertEquals(await toText(handle.readable), 'CONTENT');
        await handle.close();
        while ((await store.pendingTierMoves!()).length > 0) await new Promise((resolve) => setTimeout(resolve, 5));
        assertEquals(await on(reading), only('safe', 'CONTENT'));
      } finally {
        await teardown([vfs]);
      }
    }
  });
});

Deno.test('tiers in one folder have a move change the node alone', async () => {
  const root = await Deno.makeTempDir({ prefix: 'mrx-one-' });
  const link = `${root}-link`;
  await Deno.symlink(root, link);
  const routerManager = new RouterManager();
  await routerManager.init();
  routerManager.release();
  const disk = new DiskFileRegistry({ rootPath: root });
  try {
    for (const volatile of [undefined, new DiskFileRegistry({ rootPath: link })]) {
      const vfs = new LocalNodeVFS(new InMemoryStore({}), routerManager, { file: new TieredFileRegistry({ safe: disk, volatile }) });
      await vfs.initialize();
      await vfs.create(ADMIN_ACCESS, 'file', '/', 'boat', { attrs: { size: 0 } });
      await vfs.replace(ADMIN_ACCESS, '/boat', enc.encode('BOAT'));
      assertEquals((await vfs.moveToTier(ADMIN_ACCESS, '/boat', 'volatile')).outcome, 'recorded');
      const { path, size } = await vfs.stat(ADMIN_ACCESS, '/boat');
      assertEquals([size, (await vfs.get(ADMIN_ACCESS, '/boat')).props.tier], [4, 'volatile']);
      assertStringIncludes(await Deno.realPath(path as string), root);
    }
  } finally {
    await routerManager.dispose();
    await Deno.remove(link);
    await Deno.remove(root, { recursive: true });
  }
});
