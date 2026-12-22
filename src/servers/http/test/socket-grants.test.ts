/**
 * An open node socket keeps what opened it only while that would open it now: it closes with 4403,
 * before the write that took the access returns, when its session signs out, signs in as someone else
 * or is removed, its account is disabled, deleted or taken out of the stream's group, the stream's
 * mode, owner or group no longer lets it, or a folder on the way is closed to it or moved away; and a
 * connection through a share link closes when the link's creator loses the node. Every other socket
 * stays open.
 */

import { assert, assertEquals } from '@std/assert';
import { ADMIN_ACCESS } from '../../../lib/access/mod.ts';
import type { ShareLinkCreated } from '../../../lib/api/access.ts';
import { NODE_SOCKET_CLOSE } from '../../../lib/api/node-socket.ts';
import { accessOfUser } from '../../../lib/auth/member-gids.ts';
import { LINKS_PATH, SESSIONS_PATH } from '../../../lib/paths.ts';
import { PG_URL, pgTestContext } from '../../../testing/gates.ts';
import type { SystemTestOptions } from '../../../testing/system-test-harness.ts';
import { createTestContext, ShellClient, testCommands } from '../../../testing/mod.ts';

/** Deno's `WebSocket`, which takes the handshake's headers; the DOM's declaration hides the option. */
const WebSocketWithHeaders = WebSocket as unknown as new (url: string, options: { headers: HeadersInit }) => WebSocket;

type Socket = { ws: WebSocket; closed: Promise<CloseEvent> };

const scenario = (options: SystemTestOptions) => async (t: Deno.TestContext) => {
  const testCtx = createTestContext({ boot: true, ...options });
  const { vfs, baseUrl } = await testCtx.setup();
  const own = baseUrl.replace('localhost', '127.0.0.1');
  const admin = await testCtx.server.createShellClient();
  const run = async (line: string) => {
    const result = await admin.exec(line, { json: false });
    assert(result.success, `${line}: ${result.error}`);
  };
  const shells: ShellClient[] = [];

  const open = async (path: string, mode: string, cookie: string): Promise<Socket> => {
    const ws = new WebSocketWithHeaders(`${own.replace('http', 'ws')}/file${path}?mode=${mode}`, { headers: { origin: own, cookie } });
    const closed = new Promise<CloseEvent>((resolve) => ws.addEventListener('close', resolve, { once: true }));
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      void closed.then((event) => reject(new Error(`closed before it opened: ${event.code} ${event.reason}`)));
    });
    return { ws, closed };
  };
  /** The code `socket` closed with, or `open` when it has not a while after what may close it. */
  const ended = async ({ closed }: Socket): Promise<number | 'open'> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<'open'>((resolve) => timer = setTimeout(() => resolve('open'), 5000));
    return await Promise.race([closed.then(({ code }) => code), waited]).finally(() => clearTimeout(timer));
  };
  const isOpen = async ({ ws }: Socket): Promise<boolean> => {
    // A close frame already sent is received by then.
    await new Promise((resolve) => setTimeout(resolve, 100));
    return ws.readyState === WebSocket.OPEN;
  };
  /** The code the server closes a socket with that it does not let open. */
  const refused = async (path: string, mode: string, cookie: string): Promise<number | 'open'> => {
    const socket = await open(path, mode, cookie);
    try {
      return await ended(socket);
    } finally {
      socket.ws.close();
    }
  };
  /** A session signed in as `username`, as a page holds it. */
  const page = async (username: string) => await testCtx.harness.createHttpSession(await accessOfUser(vfs, ADMIN_ACCESS, username));
  const shellOf = async (cookie: string) => {
    const shell = await ShellClient.connect(baseUrl, cookie);
    shells.push(shell);
    return testCommands(shell);
  };
  const close = async (...sockets: Socket[]) => {
    for (const { ws } of sockets) ws.close();
    await Promise.all(sockets.map(({ closed }) => closed));
  };

  const BOARD = '/groups/club/room/board';

  try {
    await run('group-create club && group-create other');
    for (const name of ['anna', 'bo', 'cleo', 'dan']) {
      await run(`user-create ${name} && user-passwd ${name} --new-password hunter2 && group-add-member club ${name}`);
    }
    await run('chmod 0711 /groups && mknode -p -t directory -m 0770 -g club /groups/club/room');
    await run('chmod 0770 /groups/club && chown admin:club /groups/club');
    await run(`mknode -t stream -m 0660 -o anna -g club ${BOARD}`);
    await run('mknode -t stream -m 0664 -o anna -g club /tmp/open');
    await run('mknode -t stream -m 0660 -o anna -g club /tmp/drop');

    await t.step('signing the session out closes its reader and its writer, not another session of the account', async () => {
      const [first, second] = [await page('bo'), await page('bo')];
      const sockets = [await open(BOARD, 'r', first.cookie), await open('/tmp/drop', 'w', first.cookie), await open('/tmp/open', 'r', first.cookie)];
      const other = await open(BOARD, 'r', second.cookie);
      await (await shellOf(first.cookie)).shouldSucceed('logout --session');
      // The last reads what anyone may, but as the account.
      assertEquals(await Promise.all(sockets.map(ended)), sockets.map(() => NODE_SOCKET_CLOSE.forbidden));
      assert(await isOpen(other));
      await close(other);
    });

    await t.step('signing the session in as someone else, and removing it, close its sockets', async () => {
      const first = await page('bo');
      const reader = await open(BOARD, 'r', first.cookie);
      await (await shellOf(first.cookie)).shouldSucceed('login --session anna hunter2');
      assertEquals(await ended(reader), NODE_SOCKET_CLOSE.forbidden);

      const second = await page('bo');
      const other = await open(BOARD, 'r', second.cookie);
      await vfs.unlink(ADMIN_ACCESS, second.sessionPath, SESSIONS_PATH, { recursive: true, readlink: true });
      assertEquals(await ended(other), NODE_SOCKET_CLOSE.forbidden);
    });

    await t.step('a request of the session, which only notes its activity, closes nothing', async () => {
      const { cookie, sessionPath } = await page('bo');
      const reader = await open(BOARD, 'r', cookie);
      await vfs.update(ADMIN_ACCESS, sessionPath, { attrs: { lastActivity: Date.now() + 1 } });
      assert(await isOpen(reader));
      await close(reader);
    });

    await t.step('taken out of the group, the account loses its socket and opens no other with the same sign-in', async () => {
      const [bo, cleo] = [await page('bo'), await page('cleo')];
      const sockets = [await open(BOARD, 'r', bo.cookie), await open(BOARD, 'r', cleo.cookie), await open('/tmp/open', 'r', cleo.cookie)];
      await run('group-remove-member club cleo');
      assertEquals(await ended(sockets[1]), NODE_SOCKET_CLOSE.forbidden);
      assert(await isOpen(sockets[0]));
      assert(await isOpen(sockets[2]));
      assertEquals(await refused(BOARD, 'r', cleo.cookie), NODE_SOCKET_CLOSE.forbidden);
      await run('group-add-member club cleo');
      await close(sockets[0], sockets[2], await open(BOARD, 'r', cleo.cookie));
    });

    await t.step("the stream's mode, group and owner close whom they no longer let in the socket's mode", async () => {
      const [anna, bo] = [await page('anna'), await page('bo')];
      const writer = await open(BOARD, 'w', bo.cookie);
      const readers = [await open(BOARD, 'r', anna.cookie), await open(BOARD, 'r', bo.cookie)];
      await run(`chmod 0640 ${BOARD}`);
      assertEquals(await ended(writer), NODE_SOCKET_CLOSE.forbidden);
      // Their reading ends with the stream's writer, so it is read again.
      await Promise.all(readers.map(({ closed }) => closed));
      const again = [await open(BOARD, 'r', anna.cookie), await open(BOARD, 'r', bo.cookie)];
      await run(`chown anna:other ${BOARD}`);
      assertEquals(await ended(again[1]), NODE_SOCKET_CLOSE.forbidden);
      assert(await isOpen(again[0]));
      await run(`chown bo ${BOARD}`);
      assertEquals(await ended(again[0]), NODE_SOCKET_CLOSE.forbidden);
      await run(`chown anna:club ${BOARD} && chmod 0660 ${BOARD}`);
    });

    await t.step('a folder on the way closed to it, and through a softlink the folder it leads to', async () => {
      await run('ln -s /groups/club/room /tmp/room');
      const { cookie } = await page('bo');
      const sockets = [await open(BOARD, 'r', cookie), await open('/tmp/room/board', 'r', cookie)];
      const elsewhere = await open('/tmp/open', 'r', cookie);
      await run('chmod 0700 /groups/club/room');
      assertEquals(await Promise.all(sockets.map(ended)), sockets.map(() => NODE_SOCKET_CLOSE.forbidden));
      assert(await isOpen(elsewhere));
      await run('chmod 0770 /groups/club/room');
      await close(elsewhere);
    });

    await t.step('moved where it still reaches it, the stream stays open; moved out of its reach, it closes', async () => {
      const { cookie } = await page('bo');
      const reader = await open(BOARD, 'r', cookie);
      await run('mv /groups/club/room /groups/club/hall');
      assert(await isOpen(reader));
      await run('mknode -t directory -m 0700 /groups/club/closed && mv /groups/club/hall /groups/club/closed/hall');
      assertEquals(await ended(reader), NODE_SOCKET_CLOSE.forbidden);
      await run('mv /groups/club/closed/hall /groups/club/room');
    });

    await t.step('a stream in two folders stays open while one of them lets the socket reach it', async () => {
      const { cookie } = await page('bo');
      await run(`mknode -t directory -m 0770 -g club /groups/club/hall && ln ${BOARD} /groups/club/hall/board`);
      const reader = await open(BOARD, 'r', cookie);
      await run('chmod 0700 /groups/club/room');
      assert(await isOpen(reader));
      await run('chmod 0700 /groups/club/hall');
      assertEquals(await ended(reader), NODE_SOCKET_CLOSE.forbidden);
      await run('chmod 0770 /groups/club/room');
    });

    await t.step("a share link's visitor connected as its creator loses the socket when the creator does, and a reader with the link", async () => {
      await run('mknode -t directory -m 0770 -o dan -g dan /groups/club/game');
      await run('mknode -t socket -m 0660 -o admin -g club /groups/club/game/socket');
      const dan = await testCtx.server.createShellClient({ username: 'dan', password: 'hunter2' });
      shells.push(dan);
      const { link } = await dan.execJson<ShareLinkCreated>('share-link create /groups/club/game --sockets');
      const uid = (await vfs.get<{ uid: number }>(ADMIN_ACCESS, `${LINKS_PATH}/${link.id}`)).attrs.uid;
      const visitor = await testCtx.harness.createHttpSession({ uid, gid: uid, gids: [], link: { id: link.id, uid } });
      const listener = await vfs.open(ADMIN_ACCESS, '/groups/club/game/socket', { mode: 'r' });
      try {
        const player = await open('/groups/club/game/socket', 'rw', visitor.cookie);
        assert(await isOpen(player));
        await run('group-remove-member club dan');
        assertEquals(await ended(player), NODE_SOCKET_CLOSE.forbidden);
        await run('group-add-member club dan');

        const again = await open('/groups/club/game/socket', 'rw', visitor.cookie);
        await run('user-disable dan');
        assertEquals(await ended(again), NODE_SOCKET_CLOSE.forbidden);
      } finally {
        await listener.close();
      }

      await run('mknode -t stream -m 0640 -g club /groups/club/game/feed');
      await vfs.update(ADMIN_ACCESS, '/groups/club/game/feed', { props: { acl: [{ uid, mode: 0o5 }] } });
      const reader = await open('/groups/club/game/feed', 'r', visitor.cookie);
      assert(await isOpen(reader));
      await run(`share-link remove ${link.id}`);
      assertEquals(await ended(reader), NODE_SOCKET_CLOSE.gone);
    });

    await t.step('disabling and deleting the account close its sockets', async () => {
      const [bo, cleo] = [await page('bo'), await page('cleo')];
      const sockets = [await open('/tmp/open', 'r', bo.cookie), await open('/tmp/open', 'r', cleo.cookie)];
      await run('user-disable bo');
      assertEquals(await ended(sockets[0]), NODE_SOCKET_CLOSE.forbidden);
      assert(await isOpen(sockets[1]));
      await run('user-delete cleo');
      assertEquals(await ended(sockets[1]), NODE_SOCKET_CLOSE.forbidden);
    });
  } finally {
    for (const shell of shells) await shell.close();
    await testCtx.teardown();
  }
};

Deno.test({ name: 'node sockets end with what opened them: memory store', sanitizeResources: false, sanitizeOps: false }, scenario({}));

Deno.test({ name: 'node sockets end with what opened them: PostgreSQL', ignore: !PG_URL, sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const pg = pgTestContext();
  try {
    await scenario({ pg: { pool: pg.pool, prefix: pg.prefix } })(t);
  } finally {
    await pg.teardown();
  }
});
