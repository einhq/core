/**
 * VFS event emission — the foundation the pipeline engine trusts.
 * Events are also published on the system.vfs routing key.
 */

import { assertEquals } from '@std/assert';
import { type Access, ADMIN_ACCESS } from '../../lib/access/mod.ts';
import { createTestVfs } from '../../testing/test-vfs.ts';
import type { EventSubscriptionFilter, NodeEvent } from '../mod.ts';
import { VfsEventEmitter } from '../event-emitter.ts';
import { mkdir, mkfile } from './helpers.ts';
import { PATIENCE_MS } from '../../testing/patience.ts';

Deno.test('VFS events', async (t) => {
  const ctx = await createTestVfs();
  const { vfs, routerManager } = ctx;

  const events: NodeEvent[] = [];
  const routed: { routingKey: string; payload: unknown }[] = [];

  const sub = await vfs.subscribe!(() => ADMIN_ACCESS, async (event) => {
    events.push(event);
  });

  const unsubscribeRouter = routerManager.on(async (routingKey, payload) => {
    routed.push({ routingKey, payload });
  });

  const waitFor = async (predicate: () => boolean, timeoutMs = PATIENCE_MS) => {
    const start = Date.now();
    while (!predicate()) {
      if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for event');
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  try {
    await t.step('create emits created', async () => {
      await mkdir(vfs, ADMIN_ACCESS, '/', 'watched');
      await mkfile(vfs, ADMIN_ACCESS, '/watched', 'f.txt', 'v1');

      await waitFor(() => events.some((e) => e.type === 'created' && e.path === '/watched/f.txt'));
    });

    // Membership events name the container, so a consumer that cares about one
    // kind of container binds `system.vfs.<that type>.child-attached` and sees
    // every way a child can arrive there — `create` here, `link` and `mv` below.
    await t.step('create emits child-attached on the parent', async () => {
      await waitFor(() => events.some((e) => e.type === 'child-attached' && e.path === '/watched'));

      const attached = events.find((e) => e.type === 'child-attached' && e.path === '/watched')!;
      assertEquals(attached.node.type, 'directory');
      await waitFor(() => routed.some((r) => r.routingKey === 'system.vfs.directory.child-attached'));
      assertEquals(routed.some((r) => r.routingKey === 'system.vfs.file.child-attached'), false);
    });

    await t.step('link emits child-attached on the new parent', async () => {
      await mkdir(vfs, ADMIN_ACCESS, '/', 'linked');
      await vfs.link(ADMIN_ACCESS, '/watched/f.txt', '/linked', 'f.txt');

      await waitFor(() => events.some((e) => e.type === 'child-attached' && e.path === '/linked'));
      await vfs.unlink(ADMIN_ACCESS, '/linked/f.txt', '/linked');
    });

    await t.step('update emits updated with previous state', async () => {
      await vfs.update(ADMIN_ACCESS, '/watched/f.txt', { attrs: { mimetype: 'text/x-updated' } });

      // The content write may emit its own updated events; match the one
      // carrying this specific transition
      await waitFor(() =>
        events.some((e) =>
          e.type === 'updated' && e.node.attrs.mimetype === 'text/x-updated' &&
          e.previousNode?.attrs.mimetype === 'text/plain'
        )
      );
    });

    // The published form is slim — identity only — except for what a subscriber
    // cannot recover by reading the node fresh: which attrs moved, and which access props.
    await t.step('the published updated event names the attrs that changed', async () => {
      await waitFor(() => routed.some((r) => r.routingKey === 'system.vfs.file.updated' && (r.payload as { changedAttrs?: string[] }).changedAttrs?.includes('mimetype')));

      const payload = routed.find((r) => r.routingKey === 'system.vfs.file.updated' && (r.payload as { changedAttrs?: string[] }).changedAttrs?.includes('mimetype'))!
        .payload as { changedAttrs: string[] };
      assertEquals(payload.changedAttrs, ['mimetype']);
      assertEquals((payload as { changedProps?: string[] }).changedProps, undefined);
    });

    await t.step('the published updated event names the access props that changed', async () => {
      await vfs.update(ADMIN_ACCESS, '/watched/f.txt', { props: { mode: 0o070, gid: 4242 } });

      const changed = (r: { routingKey: string; payload: unknown }) =>
        r.routingKey === 'system.vfs.file.updated' && (r.payload as { changedProps?: string[] }).changedProps !== undefined;
      await waitFor(() => routed.some(changed));
      const payload = routed.find(changed)!.payload as { changedAttrs: string[]; changedProps: string[] };
      assertEquals(payload.changedProps, ['mode', 'gid']);
      assertEquals(payload.changedAttrs, []);
      await vfs.update(ADMIN_ACCESS, '/watched/f.txt', { props: { mode: 0o644, gid: 0 } });
    });

    await t.step('mv across parents emits child-detached on the old parent and child-attached on the new', async () => {
      await mkdir(vfs, ADMIN_ACCESS, '/', 'elsewhere');
      await vfs.rename(ADMIN_ACCESS, '/watched', 'f.txt', '/elsewhere', 'f.txt');

      await waitFor(() => events.some((e) => e.type === 'child-attached' && e.path === '/elsewhere'));
      assertEquals(events.some((e) => e.type === 'child-detached' && e.path === '/watched'), true);

      await vfs.rename(ADMIN_ACCESS, '/elsewhere', 'f.txt', '/watched', 'f.txt');
    });

    await t.step('rename emits moved, and says where from', async () => {
      await vfs.rename(ADMIN_ACCESS, '/watched', 'f.txt', '/watched', 'g.txt');

      await waitFor(() => events.some((e) => e.type === 'moved' && e.path === '/watched/g.txt'));
      assertEquals(events.find((e) => e.type === 'moved' && e.path === '/watched/g.txt')!.fromPath, '/watched/f.txt');
      const published = (r: { routingKey: string; payload: unknown }) => r.routingKey === 'system.vfs.file.moved' && (r.payload as { path: string }).path === '/watched/g.txt';
      await waitFor(() => routed.some(published));
      assertEquals((routed.find(published)!.payload as { fromPath?: string }).fromPath, '/watched/f.txt');
    });

    await t.step('unlink emits deleted', async () => {
      await vfs.unlink(ADMIN_ACCESS, '/watched/g.txt', '/watched');

      await waitFor(() => events.some((e) => e.type === 'deleted'));
    });

    await t.step('the published deleted event carries the attrs the node had', async () => {
      await waitFor(() => routed.some((r) => r.routingKey === 'system.vfs.file.deleted'));

      const deleted = events.find((e) => e.type === 'deleted')!;
      const payload = routed.find((r) => r.routingKey === 'system.vfs.file.deleted')!.payload as { attrs: Record<string, unknown> };
      assertEquals(payload.attrs, deleted.node.attrs);
      assertEquals(typeof payload.attrs.mimetype, 'string');
    });

    // Granular keys are what let a durable consumer bind only what it can act on: it binds the
    // handful it wants, or a pattern over them.
    await t.step('events are published on system.vfs.<nodeType>.<eventType>', async () => {
      await waitFor(() => routed.some((r) => r.routingKey === 'system.vfs.file.deleted'));

      assertEquals(routed.some((r) => r.routingKey === 'system.vfs.directory.created'), true);
      assertEquals(routed.some((r) => r.routingKey === 'system.vfs.file.created'), true);
      // The coarse key must be gone, or every consumer pays for every mutation
      assertEquals(routed.some((r) => r.routingKey === 'system.vfs'), false);
    });

    // What a pattern-bound router node is for: watching the mutation stream without knowing which
    // node types will show up in it.
    await t.step('a router node bound to system.vfs.# tails the whole stream', async () => {
      await vfs.create(ADMIN_ACCESS, 'router', '/', 'vfs-tail', { attrs: { routingKey: 'system.vfs.#' } });

      const handle = await vfs.open(ADMIN_ACCESS, '/vfs-tail', { mode: 'r' });
      const seen: { type: string; nodeType: string; path: string }[] = [];

      try {
        // A live tail, so it reads in a loop rather than once: the node's own creation is itself a
        // `system.vfs.router.created` the pattern covers, and it is already in flight.
        const collect = (async () => {
          while (!seen.some((line) => line.path === '/tailed')) {
            const data = await handle.read(1, AbortSignal.timeout(PATIENCE_MS));

            if (data.length === 0) {
              break; // aborted — the assertions below report what did arrive
            }

            seen.push(JSON.parse(new TextDecoder().decode(data).trim()));
          }
        })();

        await mkdir(vfs, ADMIN_ACCESS, '/', 'tailed');
        await collect;

        const created = seen.find((line) => line.path === '/tailed');

        assertEquals(created?.type, 'created');
        assertEquals(created?.nodeType, 'directory');
        // Two node types down one binding is the whole point; an exact key gives one.
        assertEquals(seen.some((line) => line.nodeType === 'router'), true);
      } finally {
        await handle.close();
      }
    });
  } finally {
    await sub.unsubscribe();
    unsubscribeRouter();
    await ctx.dispose();
  }
});

Deno.test('VFS events: a path that leads through softlinks', async (t) => {
  const ctx = await createTestVfs();
  const { vfs } = ctx;
  const link = (dir: string, name: string, softlink: string) => vfs.create(ADMIN_ACCESS, 'softlink', dir, name, { props: { mode: 0o777, softlink } });

  /** The paths a subscriber to `pathPrefix` hears of while `change` runs. */
  const heard = async (filter: EventSubscriptionFilter, change: () => Promise<unknown>): Promise<string[]> => {
    const paths: string[] = [];
    const sub = await vfs.subscribe!(() => ADMIN_ACCESS, (event) => void paths.push(event.path), { eventTypes: ['created'], ...filter });
    try {
      // Handlers are awaited by the write, so what it told is here when it returns.
      await change();
    } finally {
      await sub.unsubscribe();
    }
    return paths;
  };

  try {
    await mkdir(vfs, ADMIN_ACCESS, '/', 'real');
    await mkdir(vfs, ADMIN_ACCESS, '/real', 'inner');
    await mkdir(vfs, ADMIN_ACCESS, '/', 'other');
    await mkdir(vfs, ADMIN_ACCESS, '/', 'list');
    await link('/list', 'link', '/real');
    await link('/list', 'relative', '../real');

    await t.step('is matched as given unless the filter follows links', async () => {
      assertEquals(await heard({ pathPrefix: '/list/link' }, () => mkfile(vfs, ADMIN_ACCESS, '/real', 'a.txt', '')), []);
    });

    await t.step('hears of the folder the link leads to', async () => {
      const paths = await heard({ pathPrefix: '/list/link', recursive: false, followLinks: true }, async () => {
        await mkfile(vfs, ADMIN_ACCESS, '/real', 'b.txt', '');
        await mkfile(vfs, ADMIN_ACCESS, '/real/inner', 'deeper.txt', '');
        await mkfile(vfs, ADMIN_ACCESS, '/other', 'b.txt', '');
      });
      assertEquals(paths, ['/real/b.txt']);
    });

    await t.step('hears of the folder a relative link leads to', async () => {
      const paths = await heard({ pathPrefix: '/list/relative', followLinks: true }, () => mkfile(vfs, ADMIN_ACCESS, '/real', 'relative.txt', ''));
      assertEquals(paths, ['/real/relative.txt']);
    });

    await t.step('hears of a folder below the link', async () => {
      const paths = await heard({ pathPrefix: '/list/link/inner', followLinks: true }, () => mkfile(vfs, ADMIN_ACCESS, '/real/inner', 'c.txt', ''));
      assertEquals(paths, ['/real/inner/c.txt']);
    });

    await t.step('follows the link when its folder is moved', async () => {
      const paths = await heard({ pathPrefix: '/list/link/inner', followLinks: true }, async () => {
        await vfs.renameMany(ADMIN_ACCESS, [{ from: '/real', to: '/moved' }]);
        await mkfile(vfs, ADMIN_ACCESS, '/moved/inner', 'd.txt', '');
      });
      assertEquals(paths, ['/moved/inner/d.txt']);
    });

    await t.step('follows a link that takes the place of the one before', async () => {
      const paths = await heard({ pathPrefix: '/list/link', recursive: false, followLinks: true }, async () => {
        await vfs.unlink(ADMIN_ACCESS, '/list/link', '/list', { follow: false });
        await mkfile(vfs, ADMIN_ACCESS, '/moved', 'unheard.txt', '');
        await link('/list', 'link', '/other');
        await mkfile(vfs, ADMIN_ACCESS, '/other', 'e.txt', '');
      });
      assertEquals(paths, ['/list/link', '/other/e.txt']);
    });

    await t.step('follows a link that a link leads through', async () => {
      await link('/list', 'outer', '/list/link');
      const paths = await heard({ pathPrefix: '/list/outer', recursive: false, followLinks: true }, async () => {
        await mkfile(vfs, ADMIN_ACCESS, '/other', 'f.txt', '');
        await vfs.renameMany(ADMIN_ACCESS, [{ from: '/other', to: '/another' }]);
        await mkfile(vfs, ADMIN_ACCESS, '/another', 'g.txt', '');
        await vfs.unlink(ADMIN_ACCESS, '/list/link', '/list', { follow: false });
        await link('/list', 'link', '/moved');
        await mkfile(vfs, ADMIN_ACCESS, '/moved', 'h.txt', '');
      });
      assertEquals(paths, ['/other/f.txt', '/another/g.txt', '/moved/h.txt']);
    });

    await t.step('hears of a folder made where a dangling link leads', async () => {
      await link('/list', 'dangling', '/later');
      const paths = await heard({ pathPrefix: '/list/dangling', recursive: false, followLinks: true }, async () => {
        await mkdir(vfs, ADMIN_ACCESS, '/', 'later');
        await mkfile(vfs, ADMIN_ACCESS, '/later', 'i.txt', '');
      });
      assertEquals(paths, ['/later', '/later/i.txt']);
    });

    await t.step('follows a link that comes with a moved folder', async () => {
      await mkdir(vfs, ADMIN_ACCESS, '/', 'holder');
      await link('/holder', 'l', '/moved');
      const paths = await heard({ pathPrefix: '/held/l', followLinks: true }, async () => {
        await vfs.renameMany(ADMIN_ACCESS, [{ from: '/holder', to: '/held' }]);
        await mkfile(vfs, ADMIN_ACCESS, '/moved', 'j.txt', '');
      });
      assertEquals(paths, ['/moved/j.txt']);
    });

    /** How often a subscriber to `pathPrefix` is told that it leads elsewhere, at each of `changes`. */
    const told = async (pathPrefix: string, changes: (() => Promise<unknown>)[], access: Access = ADMIN_ACCESS): Promise<number[]> => {
      let count = 0;
      const sub = await vfs.subscribe!(() => access, () => {}, { pathPrefix, recursive: false, followLinks: true }, () => void count++);
      const counts: number[] = [];
      try {
        for (const change of changes) {
          count = 0;
          await change();
          counts.push(count);
        }
      } finally {
        await sub.unsubscribe();
      }
      return counts;
    };
    const point = async (path: string, softlink: string) =>
      await vfs.update(ADMIN_ACCESS, await vfs.resolveEntry(ADMIN_ACCESS, path, { follow: false }), { props: { softlink } });

    await t.step('tells when a link above the path is pointed elsewhere, and not of other changes', async () => {
      for (const folder of ['a', 'b']) {
        await mkdir(vfs, ADMIN_ACCESS, '/', folder);
        await mkdir(vfs, ADMIN_ACCESS, `/${folder}`, 'inner');
      }
      await link('/list', 'l', '/a');
      await link('/list', 'through', '/list/l');
      const changes = () => [
        () => mkfile(vfs, ADMIN_ACCESS, '/a/inner', `${crypto.randomUUID()}.txt`, ''),
        () => point('/list/l', '/b'),
        () => link('/list', crypto.randomUUID(), '/a'),
        () => point('/list/l', '/a'),
      ];
      assertEquals(await told('/list/l/inner', changes()), [0, 1, 0, 1]);
      assertEquals(await told('/list/through/inner', changes()), [0, 1, 0, 1]);
    });

    await t.step('tells when the link goes and comes', async () => {
      const counts = await told('/list/l/inner', [
        () => vfs.unlink(ADMIN_ACCESS, '/list/l', '/list', { follow: false }),
        () => link('/list', 'l', '/b'),
      ]);
      assertEquals(counts, [1, 1]);
    });

    await t.step('tells when a folder above the path is moved away and another takes its place', async () => {
      const counts = await told('/b/inner', [
        () => vfs.renameMany(ADMIN_ACCESS, [{ from: '/b', to: '/c' }]),
        () => vfs.renameMany(ADMIN_ACCESS, [{ from: '/a', to: '/b' }]),
      ]);
      assertEquals(counts, [1, 1]);
    });

    await t.step('tells when a hard link on the way is removed and made, and not of others', async () => {
      const hardLink = (path: string, name: string) => vfs.link(ADMIN_ACCESS, path, '/list', name, { follow: false });
      await mkdir(vfs, ADMIN_ACCESS, '/', 'named');
      await mkdir(vfs, ADMIN_ACCESS, '/named', 'inner');
      await link('/', 'soft', '/named');
      for (const target of ['/named', '/soft']) {
        await hardLink(target, 'h');
        const counts = await told('/list/h/inner', [
          () => vfs.unlink(ADMIN_ACCESS, '/list/h', '/list', { follow: false }),
          () => hardLink(target, 'h'),
          () => hardLink(target, 'beside'),
          () => vfs.unlink(ADMIN_ACCESS, '/list/beside', '/list', { follow: false }),
          () => vfs.unlinkMany(ADMIN_ACCESS, ['/list/h']),
          () => hardLink(target, 'h'),
        ]);
        assertEquals(counts, [1, 1, 0, 0, 1, 1], target);
        await vfs.unlink(ADMIN_ACCESS, '/list/h', '/list', { follow: false });
      }
    });

    await t.step('hears of a folder opened through a hard link by its other names', async () => {
      await mkdir(vfs, ADMIN_ACCESS, '/', 'twin');
      await mkdir(vfs, ADMIN_ACCESS, '/twin', 'inner');
      await mkdir(vfs, ADMIN_ACCESS, '/twin/inner', 'deep');
      await vfs.link(ADMIN_ACCESS, '/twin', '/list', 't');
      await link('/', 'totwin', '/list/t');
      const write = (dir: string) => mkfile(vfs, ADMIN_ACCESS, dir, `${crypto.randomUUID()}.txt`, '');
      const folders = async (pathPrefix: string, recursive: boolean, change: () => Promise<unknown>) =>
        (await heard({ pathPrefix, recursive, followLinks: true }, change)).map((path) => path.slice(0, path.lastIndexOf('/')));
      const changes = async () => {
        await write('/twin/inner');
        await write('/twin/inner/deep');
        await write('/list/t/inner');
        await write('/twin');
      };
      assertEquals(await folders('/list/t/inner', false, changes), ['/list/t/inner', '/list/t/inner']);
      assertEquals(await folders('/list/t/inner', true, changes), ['/list/t/inner', '/list/t/inner/deep', '/list/t/inner']);
      assertEquals(await folders('/totwin/inner', false, changes), ['/list/t/inner', '/list/t/inner']);
      assertEquals(await folders('/twin/inner', false, changes), ['/twin/inner', '/twin/inner']);

      // A name the folder is given, or whose folder is moved, while it is open.
      const names = await folders('/list/t/inner', false, async () => {
        await vfs.link(ADMIN_ACCESS, '/twin', '/', 'third');
        await write('/third/inner');
        await vfs.renameMany(ADMIN_ACCESS, [{ from: '/twin', to: '/twin2' }]);
        await write('/twin2/inner');
        await vfs.unlink(ADMIN_ACCESS, '/list/t', '/list', { follow: false });
        await write('/third/inner');
        await vfs.link(ADMIN_ACCESS, '/third', '/list', 't');
        await write('/third/inner');
      });
      assertEquals(names, ['/list/t/inner', '/list/t/inner', '/list/t/inner']);
    });

    await t.step('says where a node moved within the folder came from, by the name it was opened by', async () => {
      const moves: (string | undefined)[][] = [];
      const filter: EventSubscriptionFilter = { eventTypes: ['moved'], pathPrefix: '/list/t/inner', followLinks: true };
      const sub = await vfs.subscribe!(() => ADMIN_ACCESS, (event) => void moves.push([event.fromPath, event.path]), filter);
      await mkfile(vfs, ADMIN_ACCESS, '/third/inner', 'from.txt', '');
      await vfs.renameMany(ADMIN_ACCESS, [{ from: '/third/inner/from.txt', to: '/third/inner/to.txt' }]);
      await sub.unsubscribe();
      assertEquals(moves, [['/list/t/inner/from.txt', '/list/t/inner/to.txt']]);
    });

    await t.step('tells when a link on the way changes by another name of the folder it is in', async () => {
      await vfs.link(ADMIN_ACCESS, '/list', '/', 'alias');
      const counts = await told('/alias/t/inner', [
        () => vfs.unlink(ADMIN_ACCESS, '/list/t', '/list', { follow: false }),
        () => vfs.link(ADMIN_ACCESS, '/third', '/list', 't'),
        () => vfs.renameMany(ADMIN_ACCESS, [{ from: '/list/t', to: '/list/u' }]),
        () => vfs.renameMany(ADMIN_ACCESS, [{ from: '/list/u', to: '/list/t' }]),
      ]);
      assertEquals(counts, [1, 1, 1, 1]);
      await link('/list', 'turned', '/third');
      assertEquals(await told('/alias/turned', [() => point('/list/turned', '/c'), () => point('/list/turned', '/third')]), [1, 1]);
    });

    await t.step('hears of a change by a name the subscriber may not reach, and not that name', async () => {
      const visitor: Access = { uid: 5000, gid: 5000, gids: [5000] };
      await mkdir(vfs, ADMIN_ACCESS, '/', 'shut');
      await mkdir(vfs, ADMIN_ACCESS, '/shut', 'shared');
      await vfs.update(ADMIN_ACCESS, '/shut/shared', { props: { mode: 0o755 } });
      await vfs.link(ADMIN_ACCESS, '/shut/shared', '/list', 'shared');
      await vfs.update(ADMIN_ACCESS, '/shut', { props: { mode: 0o700 } });
      const paths: string[] = [];
      const filter: EventSubscriptionFilter = { eventTypes: ['created'], pathPrefix: '/list/shared', followLinks: true };
      const subs = [
        await vfs.subscribe!(() => visitor, (event) => void paths.push(event.path), filter),
        await vfs.subscribe!(() => visitor, (event) => void paths.push(event.path), { ...filter, pathPrefix: '/shut/shared' }),
      ];
      await mkfile(vfs, ADMIN_ACCESS, '/shut/shared', 'seen.txt', '');
      for (const sub of subs) await sub.unsubscribe();
      assertEquals(paths, ['/list/shared/seen.txt']);
    });

    await t.step('leaves out where a node was moved from when the subscriber may not reach it', async () => {
      const visitor: Access = { uid: 5000, gid: 5000, gids: [5000] };
      for (const name of ['a.txt', 'b.txt']) await mkfile(vfs, ADMIN_ACCESS, '/shut', name, '');
      const moves: (string | undefined)[][] = [];
      const filter: EventSubscriptionFilter = { eventTypes: ['moved'], pathPrefix: '/list/shared', followLinks: true };
      const sub = await vfs.subscribe!(() => visitor, (event) => void moves.push([event.fromPath, event.path]), filter);
      for (
        const [from, to] of [
          ['/shut/a.txt', '/shut/shared/a.txt'],
          ['/shut/b.txt', '/list/shared/b.txt'],
          ['/list/shared/b.txt', '/list/shared/c.txt'],
          ['/shut/shared', '/shut/renamed'],
        ]
      ) await vfs.renameMany(ADMIN_ACCESS, [{ from, to }]);
      await sub.unsubscribe();
      assertEquals(moves, [[undefined, '/list/shared/a.txt'], [undefined, '/list/shared/b.txt'], ['/list/shared/b.txt', '/list/shared/c.txt']]);
    });

    await t.step('tells nothing of what the subscriber may not reach', async () => {
      await mkdir(vfs, ADMIN_ACCESS, '/', 'closed');
      await vfs.update(ADMIN_ACCESS, '/closed', { props: { mode: 0o700 } });
      await link('/list', 'peek', '/closed/secret');
      const visitor: Access = { uid: 5000, gid: 5000, gids: [5000] };
      const changes = () => [
        () => mkdir(vfs, ADMIN_ACCESS, '/closed', 'secret'),
        () => vfs.renameMany(ADMIN_ACCESS, [{ from: '/closed/secret', to: '/closed/other' }]),
      ];
      assertEquals(await told('/list/peek', changes()), [1, 1]);
      assertEquals(await told('/list/peek', changes(), visitor), [0, 0]);
      const links = [
        () => point('/list/peek', '/closed/other'),
        () => vfs.unlink(ADMIN_ACCESS, '/list/peek', '/list', { follow: false }),
      ];
      assertEquals(await told('/list/peek', links, visitor), [0, 0]);
      const hardLinks = () => [
        () => vfs.link(ADMIN_ACCESS, '/closed/other', '/closed', 'again'),
        () => vfs.unlink(ADMIN_ACCESS, '/closed/again', '/closed'),
      ];
      assertEquals(await told('/closed/again', hardLinks()), [1, 1]);
      assertEquals(await told('/closed/again', hardLinks(), visitor), [0, 0]);
    });
  } finally {
    await ctx.dispose();
  }
});

Deno.test('VFS events: a link changed while a subscription first follows it is followed', async () => {
  const held = Promise.withResolvers<void>();
  const begun = Promise.withResolvers<void>();
  let target = '/a';
  let walks = 0;
  const emitter = new VfsEventEmitter(undefined, async (_access, path) => {
    const found = { legs: [path, target].map((path) => ({ path, names: [path] })), passed: new Set<string>(), id: target };
    if (++walks === 1) {
      begun.resolve();
      await held.promise;
    }
    return found;
  });
  const event = (path: string, softlink?: string) =>
    ({
      id: path,
      type: 'updated',
      path,
      node: { type: softlink ? 'softlink' : 'file', props: { mode: 0o777, uid: 0, gid: 0, softlink }, attrs: {} },
      timestamp: 0,
      uid: 0,
    }) as unknown as NodeEvent;

  const heard: string[] = [];
  const subscribing = emitter.subscribe(() => ADMIN_ACCESS, (e) => void heard.push(e.path), { pathPrefix: '/l', followLinks: true });
  await begun.promise;
  target = '/b';
  await emitter.emit(event('/l', '/b'));
  held.resolve();
  await subscribing;
  await emitter.emit(event('/a/old.txt'));
  await emitter.emit(event('/b/new.txt'));
  assertEquals(heard, ['/l', '/b/new.txt']);
});

Deno.test('VFS events: a name given or moved while a path is followed again is followed', async () => {
  for (const change of ['link', 'move']) {
    const held = Promise.withResolvers<void>();
    const begun = Promise.withResolvers<void>();
    let names = ['/l'];
    let walks = 0;
    const emitter = new VfsEventEmitter(undefined, async (_access, path) => {
      const found = { legs: [{ path, names }], passed: new Set(['folder']), id: 'folder' };
      if (++walks === 2) {
        begun.resolve();
        await held.promise;
      }
      return found;
    });
    const event = (type: string, path: string, fromPath?: string) =>
      ({ id: path, type, path, fromPath, node: { id: path, type: 'file', props: { mode: 0o777, uid: 0, gid: 0 }, attrs: {} }, timestamp: 0, uid: 0 }) as unknown as NodeEvent;

    const heard: string[] = [];
    await emitter.subscribe(() => ADMIN_ACCESS, (e) => void heard.push(e.path), { eventTypes: ['created'], pathPrefix: '/l', followLinks: true });
    names = ['/l', '/first/n'];
    const following = emitter.linksChanged([{ path: '/first/n', id: 'folder' }]);
    await begun.promise;
    names = ['/l', '/second/n'];
    if (change === 'link') await emitter.linksChanged([{ path: '/second', id: 'first' }]);
    else await emitter.emit(event('moved', '/second', '/first'));
    held.resolve();
    await following;
    await emitter.emit(event('created', '/second/n/new.txt'));
    assertEquals(heard, ['/l/new.txt'], change);
  }
});

/**
 * A handler may write to the VFS: it runs after the emitting mutation has left
 * its transaction and id-lock set. On the memory store only the lock half
 * applies — the store's transactions are no-ops — so this touches the *parent*,
 * whose lock the emitting create holds.
 */
Deno.test('VFS events: a handler may write to the VFS', async () => {
  const ctx = await createTestVfs();
  const { vfs } = ctx;

  await mkdir(vfs, ADMIN_ACCESS, '/', 'watched');

  const sub = await vfs.subscribe!(() => ADMIN_ACCESS, async (event) => {
    await vfs.update(ADMIN_ACCESS, '/watched', { attrs: { seen: event.path } });
  }, { eventTypes: ['created'], pathPrefix: '/watched' });

  try {
    // A deadlock here is a hang, not a failure, so bound it
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stuck = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('handler write deadlocked')), 5000);
    });

    try {
      await Promise.race([mkdir(vfs, ADMIN_ACCESS, '/watched', 'child'), stuck]);
    } finally {
      clearTimeout(timer);
    }

    // Handlers are awaited, so the mutation does not return until they are done
    const watched = await vfs.get(ADMIN_ACCESS, '/watched');
    assertEquals(watched.attrs.seen, '/watched/child');
  } finally {
    await sub.unsubscribe();
    await ctx.dispose();
  }
});
