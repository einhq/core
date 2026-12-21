/**
 * Hidden nodes (EIN-2119): a node with the hidden bit (`access-set --hide`) is seen only by a sign-in
 * that shows hidden things (`hidden on`, with the account's password), for a shell or the whole
 * session, whatever else grants it: its owner's bits, a group, an elevated administrator's. It is
 * hidden through every path and hard link, in search and by id, and a hidden folder hides what is
 * under it. Only its owner hides it or shows it again; hiding hidden things again reaches every open
 * shell, session, running command, node socket and response at once. Run on the memory store, and
 * on PostgreSQL when EIN_TEST_PG is set.
 */

import { assert, assertEquals, assertFalse } from '@std/assert';
import { type Access, ADMIN_ACCESS, storedAccess, verifyAccess } from '../../../../lib/access/mod.ts';
import type { AccessInfo, AccessSetResult, HiddenShown, SearchResponse, Whoami } from '../../../../lib/api/mod.ts';
import { NODE_SOCKET_CLOSE } from '../../../../lib/api/node-socket.ts';
import { accessOfUser } from '../../../../lib/auth/member-gids.ts';
import { MODE_HIDDEN } from '../../../../lib/mode/mod.ts';
import { PG_URL, pgTestContext } from '../../../../testing/gates.ts';
import { captureTime, createTestContext, ShellClient, testCommands } from '../../../../testing/mod.ts';
import type { SystemTestOptions } from '../../../../testing/system-test-harness.ts';
import type { SessionAttrs } from '../../../../vfs/types/session.ts';

const FAMILY = 7500;

/** Deno's `WebSocket`, which takes the handshake's headers; the DOM's declaration hides the option. */
const WebSocketWithHeaders = WebSocket as unknown as new (url: string, options: { headers: HeadersInit }) => WebSocket;

/** A file a response takes several reads to send, so it is still under way when hidden things are hidden. */
const BIG = 32 * 1024 * 1024;

const scenario = (options: SystemTestOptions) => async (t: Deno.TestContext) => {
  const testCtx = createTestContext({ boot: true, ...options });
  const { vfs, baseUrl, cem } = await testCtx.setup();
  const admin = await testCtx.server.createShellClient();
  const cmd = testCommands(admin);
  const shells: ShellClient[] = [];
  const signIn = async (username: string) => {
    const shell = await testCtx.server.createShellClient({ username, password: 'hunter2' });
    shells.push(shell);
    return shell;
  };
  const accessOf = (username: string): Promise<Access> => accessOfUser(vfs, ADMIN_ACCESS, username);
  const reads = async (shell: ShellClient, path: string) => (await shell.exec(`cat ${path}`)).success;
  const fails = async (shell: ShellClient, command: string, message: string) => {
    const result = await shell.exec(command);
    assertFalse(result.success, `${command} succeeded`);
    assert(result.error?.includes(message), `${command}: ${result.error}`);
  };
  /** A session of `username` as a page holds it, with a shell connected to it as the page's. */
  const shown = async (username: string): Promise<Access> => ({ ...await accessOf(username), seesHidden: true });
  const page = async (username: string, access?: Access) => {
    const session = await testCtx.harness.createHttpSession({ ...access ?? await accessOf(username), sid: crypto.randomUUID() });
    const shell = await ShellClient.connect(baseUrl, session.cookie);
    shells.push(shell);
    return { ...session, shell };
  };

  try {
    await t.step('setup: a family, a photo shared with it, and the same photo in a second album', async () => {
      await cmd.shouldSucceed(`group-create family --gid ${FAMILY}`);
      for (const name of ['anna', 'bo', 'cecilia']) {
        await cmd.shouldSucceed(`user-create ${name} && user-passwd ${name} --new-password hunter2`);
      }
      await cmd.shouldSucceed('group-add-member family anna && group-add-member family bo && group-add-member sudo bo');
      await cmd.shouldSucceed('mkdir -p /share && chmod 0755 /share');
      await cmd.shouldSucceed('mkdir /share/album /share/other && chown anna:family /share/album /share/other && chmod 0770 /share/album /share/other');
      for (const name of ['beach.jpg', 'secret.jpg']) {
        await cmd.shouldSucceed(`echo ${name} > /share/album/${name} && chown anna:family /share/album/${name} && chmod 0660 /share/album/${name}`);
        await vfs.update(ADMIN_ACCESS, `/share/album/${name}`, { attrs: { mimetype: 'image/jpeg', ...captureTime('2001-05-01T10:00:00') } });
      }
      await cmd.shouldSucceed('ln /share/album/secret.jpg /share/other/secret.jpg');
    });

    await t.step('a sign-in does not show hidden things', async () => {
      assertEquals((await accessOf('anna')).seesHidden, undefined);
      const shell = await signIn('anna');
      assertEquals((await shell.execJson<Whoami>('user-whoami')).seesHidden, false);
      assertEquals(await shell.execJson<HiddenShown>('hidden'), { on: false });
    });

    await t.step('the owner hides a photo shared with the family, and then nobody sees it, the owner too', async () => {
      const anna = await signIn('anna');
      const made = await anna.execJson<AccessSetResult>('access-set /share/album/secret.jpg --hide');
      assertEquals([made.updated, made.failed], [1, 0]);
      const node = await vfs.get(ADMIN_ACCESS, '/share/album/secret.jpg');
      assertEquals([node.props.gid, node.props.mode], [FAMILY, 0o660 | MODE_HIDDEN]);
      assertFalse(await reads(anna, '/share/album/secret.jpg'));
      assertFalse(await reads(await signIn('bo'), '/share/album/secret.jpg'));
      assert(await reads(anna, '/share/album/beach.jpg'));
      // Hidden, it is out of reach for changing too.
      await fails(anna, 'chmod 0600 /share/album/secret.jpg', 'denied');
    });

    await t.step('nobody sees it through another path, in search or by id', async () => {
      for (const name of ['anna', 'bo', 'cecilia']) {
        const shell = await signIn(name);
        assertFalse(await reads(shell, '/share/other/secret.jpg'), `${name} reads the hard link`);
        const found = await shell.execJson<SearchResponse>('search --within /share');
        assertEquals(found.results.map((hit) => hit.path.split('/').pop()).filter((name) => name !== 'beach.jpg'), [], `${name}'s search`);
        const id = (await vfs.get(ADMIN_ACCESS, '/share/album/secret.jpg')).id;
        const access = await accessOf(name);
        for (const entry of await vfs.resolveId(access, id).catch(() => [])) {
          assertFalse(verifyAccess(access, (await vfs.get(ADMIN_ACCESS, entry.absPath)).props, 'r'), `${name} reads ${entry.absPath} by id`);
        }
      }
    });

    await t.step('the owner shows hidden things with the password, sees it everywhere, and hides them again', async () => {
      const anna = await signIn('anna');
      const as = testCommands(anna);
      await fails(anna, 'hidden on --password=wrong', 'authentication failed');
      assertFalse(await reads(anna, '/share/album/secret.jpg'));
      assertEquals((await anna.exec('hidden on --password=-', { stdin: 'hunter2' })).success, true);
      assert(await reads(anna, '/share/album/secret.jpg'));
      assert(await reads(anna, '/share/other/secret.jpg'));
      assertEquals((await anna.execJson<Whoami>('user-whoami')).seesHidden, true);
      const found = (await anna.execJson<SearchResponse>('search --within /share')).results.map((hit) => hit.path.split('/').pop());
      assertEquals([...new Set(found)].sort(), ['beach.jpg', 'secret.jpg']);
      // `--hidden` narrows a search to the hidden media; a sign-in not showing them finds none.
      const only = (await anna.execJson<SearchResponse>('search --within /share --hidden')).results.map((hit) => hit.path.split('/').pop());
      assertEquals([...new Set(only)], ['secret.jpg']);
      assertEquals((await anna.execJson<SearchResponse>('search --under /share/album --hidden')).results.map((hit) => hit.path.split('/').pop()), ['secret.jpg']);
      assertEquals((await (await signIn('anna')).execJson<SearchResponse>('search --within /share --hidden')).results, []);
      // Another shell of hers stays as it signed in.
      assertFalse(await reads(await signIn('anna'), '/share/album/secret.jpg'));
      await as.shouldSucceed('hidden off');
      assertFalse(await reads(anna, '/share/album/secret.jpg'));
      const log = await admin.execJson<{ event: string }[]>('access-log --event hidden-on --event hidden-on-failed');
      assertEquals(log.slice(0, 2).map((entry) => entry.event), ['hidden-on', 'hidden-on-failed']);
    });

    await t.step('hiding them again in a shell kills what runs there seeing them, and nothing in another shell', async () => {
      const { uid } = await accessOf('anna');
      const sleeping = () =>
        cem.states().filter((state) => state.state === 'running' && state.opts?.access.uid === uid && state.name === 'sleep').map((state) => state.opts!.args[0]).sort();
      const anna = await signIn('anna');
      const other = await signIn('anna');
      const as = testCommands(anna);
      await as.shouldSucceed('sleep 300 &');
      await as.shouldSucceed('hidden on --password=hunter2');
      await as.shouldSucceed('sleep 301 &');
      await as.shouldSucceed('{ sleep 302; } & disown');
      await testCommands(other).shouldSucceed('hidden on --password=hunter2');
      await testCommands(other).shouldSucceed('sleep 303 &');
      assertEquals(sleeping(), ['300', '301', '302', '303']);
      // The command that hides them is spared: it answers.
      assertEquals((await anna.execJson<HiddenShown>('hidden off')).on, false);
      assertEquals(sleeping(), ['300', '303']);
      assert(await reads(other, '/share/album/secret.jpg'));
      await testCommands(other).shouldSucceed('hidden off');
      assertEquals(sleeping(), ['300']);
    });

    await t.step('whoever it is shared with sees it only while showing hidden things; nobody else ever; only its owner hides or shows it', async () => {
      const bo = await signIn('bo');
      await testCommands(bo).shouldSucceed('hidden on --password=hunter2');
      assert(await reads(bo, '/share/album/secret.jpg'));
      await fails(bo, 'access-set /share/album/secret.jpg --unhide', "change the owner's bits");
      await fails(bo, 'access-set /share/album/beach.jpg --hide', "change the owner's bits");
      const cecilia = await signIn('cecilia');
      await testCommands(cecilia).shouldSucceed('hidden on --password=hunter2');
      assertFalse(await reads(cecilia, '/share/album/secret.jpg'));
      // A sign-in made an administrator's does not see it either, until it shows hidden things.
      const elevated = await signIn('bo');
      await testCommands(elevated).shouldSucceed('user-elevate --password=hunter2');
      assertFalse(await reads(elevated, '/share/album/secret.jpg'));
      assert(await reads(elevated, '/share/album/beach.jpg'));
      await testCommands(elevated).shouldSucceed('hidden on --password=hunter2');
      assert(await reads(elevated, '/share/album/secret.jpg'));
    });

    await t.step('a mode given to it, or to its folder with what is in it, keeps it hidden', async () => {
      const anna = await signIn('anna');
      await testCommands(anna).shouldSucceed('hidden on --password=hunter2 && chmod 0640 /share/album/secret.jpg');
      assertEquals((await vfs.get(ADMIN_ACCESS, '/share/album/secret.jpg')).props.mode, 0o640 | MODE_HIDDEN);
      await testCommands(anna).shouldSucceed('access-set /share/album --mode 0770');
      assertEquals((await vfs.get(ADMIN_ACCESS, '/share/album/secret.jpg')).props.mode, 0o770 | MODE_HIDDEN);
      assertEquals((await vfs.get(ADMIN_ACCESS, '/share/album/beach.jpg')).props.mode, 0o770);
    });

    await t.step('access-info says it is hidden, and who sees it once they show hidden things', async () => {
      // The administrator's own sign-in is no exception: it shows hidden things with its password.
      assertFalse((await admin.exec('access-info /share/album/secret.jpg')).success);
      await cmd.shouldSucceed('hidden on --password=admin');
      const info = await admin.execJson<AccessInfo>('access-info /share/album/secret.jpg');
      assertEquals(info.hidden, true);
      const row = (name: string) => info.effective.find((entry) => entry.username === name);
      assertEquals([row('anna')?.level, row('anna')?.via], ['edit', 'owner']);
      assertEquals([row('bo')?.level, row('bo')?.viaGroup], ['edit', 'family']);
      assertEquals(row('cecilia'), undefined);
      assertEquals((await admin.execJson<AccessInfo>('access-info /share/album/beach.jpg')).hidden, false);
    });

    await t.step('sharing every exception like the album leaves hidden nodes alone, which access-info marks', async () => {
      await cmd.shouldSucceed('access-set /share/album/secret.jpg --pin');
      await cmd.shouldSucceed('echo pier > /share/album/pier.jpg && chown anna:family /share/album/pier.jpg && access-set /share/album/pier.jpg --mode 0600 --pin');
      const info = await admin.execJson<AccessInfo>('access-info /share/album');
      const exception = (name: string) => info.exceptions.find((each) => each.name === name);
      assertEquals([exception('secret.jpg')?.hidden, exception('pier.jpg')?.hidden], [true, undefined]);
      const result = await admin.execJson<AccessSetResult>('access-set /share/album --pinned-below --reference /share/album --unpin');
      assertEquals([result.updated, result.failed], [1, 0]);
      assertEquals((await vfs.get(ADMIN_ACCESS, '/share/album/secret.jpg')).props.mode, 0o770 | MODE_HIDDEN);
      assertEquals((await vfs.get(ADMIN_ACCESS, '/share/album/pier.jpg')).props.mode, 0o770);
      await cmd.shouldSucceed('rm /share/album/pier.jpg && access-set /share/album/secret.jpg --unpin');
    });

    await t.step('a hidden folder hides what is under it, which is not hidden itself', async () => {
      await cmd.shouldSucceed('echo note > /share/other/note.txt && chown anna:family /share/other/note.txt && chmod 0660 /share/other/note.txt');
      const bo = await signIn('bo');
      assert(await reads(bo, '/share/other/note.txt'));
      await testCommands(await signIn('anna')).shouldSucceed('access-set /share/other --hide --no-recursive');
      assertEquals((await vfs.get(ADMIN_ACCESS, '/share/other/note.txt')).props.mode, 0o660);
      assertFalse(await reads(bo, '/share/other/note.txt'));
      assertFalse((await bo.execJson<SearchResponse>('search --within /share')).results.some((hit) => hit.path === '/share/other/note.txt'));
      await testCommands(bo).shouldSucceed('hidden on --password=hunter2');
      assert(await reads(bo, '/share/other/note.txt'));
      const anna = testCommands(await signIn('anna'));
      await anna.shouldSucceed('hidden on --password=hunter2 && access-set /share/other --unhide --no-recursive');
      assert(await reads(await signIn('bo'), '/share/other/note.txt'));
    });

    await t.step('hiding them again for the session reaches every shell, page, node socket and response of it', async () => {
      const stream = await vfs.create(ADMIN_ACCESS, 'stream', '/share/album', 'diary', { props: { uid: 0, gid: FAMILY, mode: 0o070 | MODE_HIDDEN } });
      await vfs.create(ADMIN_ACCESS, 'stream', '/share/album', 'news', { props: { uid: 0, gid: FAMILY, mode: 0o070 } });
      assert(stream);
      const first = await page('anna', await shown('anna'));
      const second = await ShellClient.connect(baseUrl, first.cookie);
      shells.push(second);
      assert(await reads(second, '/share/album/secret.jpg'));
      const wsBase = baseUrl.replace('http', 'ws');
      const socket = (path: string) => {
        const ws = new WebSocketWithHeaders(`${wsBase}/file${path}?mode=r`, { headers: { origin: baseUrl, cookie: first.cookie } });
        const opened = new Promise<void>((resolve, reject) => {
          ws.addEventListener('open', () => resolve(), { once: true });
          ws.addEventListener('close', (event) => reject(new Error(`closed: ${event.code} ${event.reason}`)), { once: true });
        });
        const closed = new Promise<CloseEvent>((resolve) => ws.addEventListener('close', resolve, { once: true }));
        return { ws, opened, closed };
      };
      const diary = socket('/share/album/diary');
      const news = socket('/share/album/news');
      await Promise.all([diary.opened, news.opened]);

      // Downloads, a stream read over HTTP and an archive under way, each started showing hidden things.
      for (const [name, mode] of [['film.mp4', 0o070 | MODE_HIDDEN], ['home.mp4', 0o070]] as const) {
        await vfs.create(ADMIN_ACCESS, 'file', '/share/album', name, { props: { uid: 0, gid: FAMILY, mode } });
        const handle = await vfs.open(ADMIN_ACCESS, `/share/album/${name}`, { mode: 'w' });
        await handle.write(new Uint8Array(BIG));
        await handle.close();
      }
      /** A response under way: its first bytes read, and how it ends once the rest is read. */
      const started = async (response: Promise<Response>, status = 200) => {
        const res = await response;
        assertEquals(res.status, status);
        const reader = res.body!.getReader();
        let length = (await reader.read()).value?.length ?? 0;
        return async (): Promise<number | 'cut'> => {
          try {
            for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) length += chunk.value.length;
            return length;
          } catch {
            return 'cut';
          }
        };
      };
      const get = (path: string) => fetch(`${baseUrl}/file${path}`, { headers: { cookie: first.cookie } });
      const archived = await (await fetch(`${baseUrl}/archive`, {
        method: 'POST',
        headers: { cookie: first.cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: ['/share/album/film.mp4'] }),
      })).json() as { url: string };
      const film = await started(get('/share/album/film.mp4'));
      const range = await started(fetch(`${baseUrl}/file/share/album/film.mp4`, { headers: { cookie: first.cookie, range: 'bytes=1-' } }), 206);
      const home = await started(get('/share/album/home.mp4'));
      const zip = await started(fetch(`${baseUrl}${archived.url}`, { headers: { cookie: first.cookie } }));
      const live = get('/share/album/diary');
      assertEquals((await live).headers.get('cache-control'), 'no-store');
      const reader = (await live).body!.getReader();
      // Nobody writes the stream, so its read ends only when the response is cut.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const watched = Promise.race([reader.read().then(() => 'read', () => 'cut'), new Promise<string>((resolve) => timer = setTimeout(() => resolve('open'), 5000))]);

      const off = await first.shell.execJson<HiddenShown & { handover?: string }>('hidden off --session');
      assertEquals(off.on, false);
      assert(off.handover);
      assertEquals((await diary.closed).code, NODE_SOCKET_CLOSE.forbidden);
      assertEquals(news.ws.readyState, WebSocket.OPEN);
      news.ws.close();
      await news.closed;
      assertEquals([await film(), await range(), await zip(), await watched], ['cut', 'cut', 'cut', 'cut']);
      clearTimeout(timer);
      // What it reads without showing hidden things goes on to its end.
      assertEquals(await home(), BIG);
      assertFalse(await reads(second, '/share/album/secret.jpg'));
      assertFalse(await reads(first.shell, '/share/album/secret.jpg'));
      const stored = storedAccess((await vfs.get<SessionAttrs>(ADMIN_ACCESS, first.sessionPath)).attrs.access);
      assertEquals(stored.seesHidden, undefined);
    });

    await t.step('signing the session out cuts what it read only by showing hidden things', async () => {
      const { cookie, shell } = await page('anna', await shown('anna'));
      const res = await fetch(`${baseUrl}/file/share/album/diary`, { headers: { cookie } });
      assertEquals(res.status, 200);
      const watched = res.body!.getReader().read().then(() => 'read', () => 'cut');
      await testCommands(shell).shouldSucceed('logout --session');
      assertEquals(await watched, 'cut');
    });

    await t.step('showing them for the session shows them in its open shells, under a new secret', async () => {
      const { shell, sessionPath } = await page('bo');
      const before = (await vfs.get<SessionAttrs>(ADMIN_ACCESS, sessionPath)).attrs.secret;
      const { handover } = await shell.execJson<HiddenShown & { handover?: string }>('hidden on --session --password=hunter2');
      const after = await vfs.get<SessionAttrs>(ADMIN_ACCESS, sessionPath);
      assert(after.attrs.secret !== before && after.attrs.handover?.token === handover);
      assertEquals(storedAccess(after.attrs.access).seesHidden, true);
      assert(await reads(shell, '/share/album/secret.jpg'));
    });

    await t.step('a sign-in showing things as a group, a share link and the guest never see hidden things', async () => {
      const shell = await signIn('anna');
      await testCommands(shell).shouldSucceed('hidden on --password=hunter2');
      assert(await reads(shell, '/share/album/secret.jpg'));
      assertFalse((await shell.exec('show-as family cat /share/album/secret.jpg')).success);
      assert((await shell.exec('show-as family cat /share/album/beach.jpg')).success);
      assertEquals(storedAccess({ uid: 3, gid: 3, gids: [3], seesHidden: true }).seesHidden, true);
      assertEquals(storedAccess({ uid: 3, gid: 3, gids: [3], seesHidden: true, link: { id: 'x' } }).seesHidden, undefined);
      assertEquals(storedAccess({ uid: 3, gid: 3, gids: [3], seesHidden: 'yes' }).seesHidden, undefined);
    });
  } finally {
    for (const shell of shells) shell.close();
    admin.close();
    await testCtx.teardown();
  }
};

Deno.test({ name: 'hidden nodes: memory store', sanitizeResources: false, sanitizeOps: false }, scenario({}));

Deno.test({ name: 'hidden nodes: PostgreSQL', ignore: !PG_URL, sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const pg = pgTestContext();
  try {
    await scenario({ pg: { pool: pg.pool, prefix: pg.prefix } })(t);
  } finally {
    await pg.teardown();
  }
});
