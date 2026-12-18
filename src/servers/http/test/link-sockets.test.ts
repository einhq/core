/**
 * A share link made with `--sockets`: its visitor, who writes nothing else, connects to a socket node
 * under what it opens, one made after the link too, as the link's creator, and the listener is told
 * the link, and to one elsewhere through a softlink under it that the creator or an administrator
 * made, never through one someone else put there. Nothing else outside what it opens, no stream, and nothing through a link without `--sockets`;
 * turning the link off or its expiry closes the connections. `--page` names the page it opens. A
 * link into a group's folder, which nobody outside the group passes through, is given passing
 * through it, and loses that with the rest.
 */

import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import type { SocketListener } from '../../../registries/socket/types.ts';
import { ADMIN_ACCESS } from '../../../lib/access/mod.ts';
import type { Access } from '../../../lib/access/types.ts';
import type { ShareLink, ShareLinkCreated, ShareLinkOpened } from '../../../lib/api/access.ts';
import { NODE_SOCKET_CLOSE } from '../../../lib/api/node-socket.ts';
import { accessOfUid } from '../../../lib/auth/member-gids.ts';
import { LINKS_PATH, USERS_PATH } from '../../../lib/paths.ts';
import { createTestContext } from '../../../testing/mod.ts';

/** Deno's `WebSocket`, which takes the handshake's headers; the DOM's declaration hides the option. */
const WebSocketWithHeaders = WebSocket as unknown as new (url: string, options: { headers: HeadersInit }) => WebSocket;

// Booted, so accounts and groups are made as on any instance, and `/var/links` at boot.
const testCtx = createTestContext({ boot: true });

type Socket = { ws: WebSocket; messages: Uint8Array[]; opened: Promise<void>; closed: Promise<CloseEvent>; received(count: number): Promise<void> };

Deno.test({
  name: 'share link sockets',
  sanitizeResources: false,
  sanitizeOps: false,
}, async (t) => {
  const { vfs, baseUrl } = await testCtx.setup();
  const own = baseUrl.replace('localhost', '127.0.0.1');
  const wsBase = own.replace('http', 'ws');
  const admin = await testCtx.server.createShellClient();

  const open = (path: string, query: string, cookie: string): Socket => {
    const ws = new WebSocketWithHeaders(`${wsBase}/file${path}?${query}`, { headers: { cookie, origin: own } });
    ws.binaryType = 'arraybuffer';
    const messages: Uint8Array[] = [];
    const waiters: { count: number; resolve: () => void }[] = [];
    ws.addEventListener('message', (event) => {
      messages.push(new Uint8Array(event.data as ArrayBuffer));
      for (const waiter of waiters.filter((w) => messages.length >= w.count)) waiter.resolve();
    });
    const closed = new Promise<CloseEvent>((resolve) => ws.addEventListener('close', resolve, { once: true }));
    const opened = new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      closed.then((event) => reject(new Error(`closed before it opened: ${event.code} ${event.reason}`)));
    });
    opened.catch(() => {});
    const received = (count: number) => messages.length >= count ? Promise.resolve() : new Promise<void>((resolve) => waiters.push({ count, resolve }));
    return { ws, messages, opened, closed, received };
  };
  /** The close a socket that may not open ends with; one that opens is closed with 4999, which no refusal is. */
  const refused = async (path: string, query: string, cookie: string) => {
    const socket = open(path, query, cookie);
    socket.opened.then(() => socket.ws.close(4999, 'it opened'), () => {});
    const { code } = await socket.closed;
    return code;
  };

  const anna = () => testCtx.server.createShellClient({ username: 'anna', password: 'secret1' });
  let annaAccess: Access | undefined;
  /** A visitor's cookie, holding the link `id`: what `share-link open --session` leaves a browser with. */
  const visitor = async (id: string) => {
    const uid = (await vfs.get<{ uid: number }>(ADMIN_ACCESS, `${LINKS_PATH}/${id}`)).attrs.uid;
    return (await testCtx.harness.createHttpSession({ uid, gid: uid, gids: [], link: { id, uid } })).cookie;
  };
  /** anna listening on `path`, which the test closes. */
  const listen = async (path: string) => await vfs.open(annaAccess!, path, { mode: 'r' }) as SocketListener;

  let game: ShareLinkCreated | undefined;
  let gameUid = 0;
  let cookie = '';

  try {
    await t.step('setup: anna in the club, a game folder, and a socket outside it', async () => {
      for (
        const line of [
          'user-create anna && user-passwd anna --new-password secret1',
          'group-create club && group-add-member club anna',
          'chmod 0711 /groups',
          'mknode -p -t directory -m 0770 -g club /groups/club/game',
          'chmod 0770 /groups/club && chown admin:club /groups/club',
          'chown anna:club /groups/club/game',
          'mknode -t socket -m 0666 -o anna -g club /groups/club/lobby',
          'mknode -t stream -m 0666 -o anna -g club /groups/club/game/feed',
        ]
      ) {
        const result = await admin.exec(line, { json: false });
        assert(result.success, `${line}: ${result.error}`);
      }
      const uid = (await vfs.get<{ uid: number }>(ADMIN_ACCESS, `${USERS_PATH}/anna`)).attrs.uid;
      annaAccess = await accessOfUid(vfs, uid);
    });

    await t.step('create keeps --page and --sockets, list shows them, and open answers the page', async () => {
      const client = await anna();
      assertStringIncludes((await client.exec('share-link create /groups/club/game --page //elsewhere.example')).error ?? '', 'a page of the Web UI');
      assertStringIncludes((await client.exec('share-link create /groups/club/game --page /games/../admin')).error ?? '', 'a page of the Web UI');

      game = await client.execJson<ShareLinkCreated>('share-link create /groups/club/game --page /games/club/game --sockets');
      assertEquals([game.link.page, game.link.sockets], ['/games/club/game', true]);
      // The club's folder lets the link pass, and only pass; /groups let everyone through already.
      gameUid = (await vfs.get<{ uid: number }>(ADMIN_ACCESS, `${LINKS_PATH}/${game.link.id}`)).attrs.uid;
      const entries = async (path: string) => ((await vfs.get(ADMIN_ACCESS, path)).props.acl ?? []).filter((entry) => entry.uid === gameUid);
      assertEquals(await entries('/groups/club'), [{ uid: gameUid, mode: 0o1 }]);
      assertEquals(await entries('/groups'), []);
      const listed = await client.execJson<ShareLink[]>('share-link list /groups/club/game');
      assertEquals(listed.map((link) => [link.page, link.sockets]), [['/games/club/game', true]]);
      assertStringIncludes(String((await client.exec('share-link list', { json: false })).data), '  at /games/club/game  sockets');

      const guest = await testCtx.server.createShellClient({ login: false });
      const opened = await guest.execJson<ShareLinkOpened>(`share-link open ${game.link.token}`);
      assertEquals(opened.route, '/games/club/game');
      cookie = await visitor(game.link.id);
    });

    await t.step('its visitor connects to a socket made under it since, as anna, and the listener is told the link', async () => {
      assert(
        (await admin.exec('mknode -p -t directory /groups/club/game/servers/one && mknode -t socket -m 0666 -o anna -g club /groups/club/game/servers/one/socket', {
          json: false,
        })).success,
      );
      const listener = await listen('/groups/club/game/servers/one/socket');
      try {
        const player = open('/groups/club/game/servers/one/socket', 'mode=rw', cookie);
        await player.opened;
        player.ws.send(new Uint8Array([1]));
        const connection = (await listener.accept())!;
        assertEquals(connection.peer, { uid: annaAccess!.uid, gid: annaAccess!.gid, link: game!.link.id });
        assertEquals(await connection.read(1024), new Uint8Array([1]));
        await connection.write(new Uint8Array([2]));
        await player.received(1);
        assertEquals(player.messages, [new Uint8Array([2])]);
        player.ws.close();
        await player.closed;
      } finally {
        await listener.close();
      }
    });

    await t.step('a socket in a folder everyone writes to under it, which takes no access list from it, counts too', async () => {
      assert((await admin.exec('mknode -t directory -m 1777 /groups/club/game/open && mknode -t directory -m 0755 /groups/club/game/open/two', { json: false })).success);
      assert((await admin.exec('mknode -t socket -m 0666 -o anna -g club /groups/club/game/open/two/socket', { json: false })).success);
      assertEquals((await vfs.get(ADMIN_ACCESS, '/groups/club/game/open/two/socket')).props.acl ?? [], []);
      const listener = await listen('/groups/club/game/open/two/socket');
      try {
        const player = open('/groups/club/game/open/two/socket', 'mode=rw', cookie);
        await player.opened;
        player.ws.send(new Uint8Array([3]));
        const connection = (await listener.accept())!;
        assertEquals(await connection.read(1024), new Uint8Array([3]));
        player.ws.close();
        await player.closed;
      } finally {
        await listener.close();
      }
    });

    await t.step("a socket elsewhere, through a softlink under it the creator or an administrator made, but not someone else's", async () => {
      for (
        const line of [
          'user-create bob && user-passwd bob --new-password secret2 && group-add-member club bob',
          'mknode -p -t directory -m 0770 -g club /groups/club/elsewhere/three',
          'chown anna:club /groups/club/elsewhere/three',
          'mknode -t socket -m 0666 -o anna -g club /groups/club/elsewhere/three/socket',
          'ln -s /groups/club/elsewhere /groups/club/game/by-admin',
          'chmod 0777 /groups/club/game',
        ]
      ) {
        const result = await admin.exec(line, { json: false });
        assert(result.success, `${line}: ${result.error}`);
      }
      const bob = await testCtx.server.createShellClient({ username: 'bob', password: 'secret2' });
      assert((await bob.exec('ln -s /groups/club/elsewhere /groups/club/game/by-bob', { json: false })).success);
      assert((await (await anna()).exec('ln -s /groups/club/elsewhere /groups/club/game/by-anna', { json: false })).success);
      const listener = await listen('/groups/club/elsewhere/three/socket');
      try {
        for (const via of ['by-admin', 'by-anna']) {
          const player = open(`/groups/club/game/${via}/three/socket`, 'mode=rw', cookie);
          await player.opened;
          player.ws.send(new Uint8Array([4]));
          const connection = (await listener.accept())!;
          assertEquals(connection.peer, { uid: annaAccess!.uid, gid: annaAccess!.gid, link: game!.link.id });
          assertEquals(await connection.read(1024), new Uint8Array([4]));
          player.ws.close();
          await player.closed;
        }
        assertEquals(await refused('/groups/club/game/by-bob/three/socket', 'mode=rw', cookie), NODE_SOCKET_CLOSE.forbidden);
        assertEquals(await refused('/groups/club/elsewhere/three/socket', 'mode=rw', cookie), NODE_SOCKET_CLOSE.forbidden);
      } finally {
        await listener.close();
        assert((await admin.exec('chmod 0770 /groups/club/game', { json: false })).success);
      }
    });

    await t.step('nothing else: a socket outside it, a stream under it, a socket through a link without --sockets', async () => {
      const lobby = await listen('/groups/club/lobby');
      try {
        assertEquals(await refused('/groups/club/lobby', 'mode=rw', cookie), NODE_SOCKET_CLOSE.forbidden);
      } finally {
        await lobby.close();
      }
      assertEquals(await refused('/groups/club/game/feed', 'mode=w', cookie), NODE_SOCKET_CLOSE.forbidden);

      const plain = await (await anna()).execJson<ShareLinkCreated>('share-link create /groups/club/game');
      assertEquals(plain.link.sockets, undefined);
      const listener = await listen('/groups/club/game/servers/one/socket');
      try {
        assertEquals(await refused('/groups/club/game/servers/one/socket', 'mode=rw', await visitor(plain.link.id)), NODE_SOCKET_CLOSE.forbidden);
      } finally {
        await listener.close();
      }
    });

    await t.step('turning the link off closes its connections, and it connects to nothing more', async () => {
      const listener = await listen('/groups/club/game/servers/one/socket');
      try {
        const player = open('/groups/club/game/servers/one/socket', 'mode=rw', cookie);
        await player.opened;
        await (await anna()).execJson(`share-link remove ${game!.link.id}`);
        const end = await player.closed;
        assertEquals([end.code, end.reason], [NODE_SOCKET_CLOSE.gone, 'the link was turned off']);
        assertEquals(((await vfs.get(ADMIN_ACCESS, '/groups/club')).props.acl ?? []).some((entry) => entry.uid === gameUid), false, 'its passing through went with it');
        // The session is the guest's again, which is asked to sign in.
        assertEquals(await refused('/groups/club/game/servers/one/socket', 'mode=rw', cookie), NODE_SOCKET_CLOSE.signIn);
      } finally {
        await listener.close();
      }
    });

    await t.step("the link's expiry closes its connections", async () => {
      const soon = await (await anna()).execJson<ShareLinkCreated>(`share-link create /groups/club/game --sockets --expires ${Date.now() + 1500}`);
      const listener = await listen('/groups/club/game/servers/one/socket');
      try {
        const player = open('/groups/club/game/servers/one/socket', 'mode=rw', await visitor(soon.link.id));
        await player.opened;
        const end = await player.closed;
        assertEquals([end.code, end.reason], [NODE_SOCKET_CLOSE.gone, 'the link has expired']);
      } finally {
        await listener.close();
      }
    });
  } finally {
    await testCtx.teardown();
  }
});
