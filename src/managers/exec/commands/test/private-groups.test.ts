/**
 * Private groups (EIN-2040): a group the administrator makes private is off in every sign-in until a
 * member turns it on with their password (`group-use`), for a shell or the whole session. Media its
 * owner gives to it at mode `0070` is then seen, by its owner too, only while it is on: through
 * every path and hard link, in search and by id. A member makes something private with the group
 * off, but cannot undo it; turning the group off, leaving it, or the group being made private
 * reaches every open shell, session, running command, node socket and response at once.
 * `access-info` says who sees a node only while the group is on. Run on the memory store, and on
 * PostgreSQL when EIN_TEST_PG is set.
 */

import { assert, assertEquals, assertFalse } from '@std/assert';
import { type Access, ADMIN_ACCESS, storedAccess, verifyAccess } from '../../../../lib/access/mod.ts';
import type { AccessInfo, AccessSetResult, GroupEntry, GroupInfo, PrivateGroupUse, SearchResponse, Whoami } from '../../../../lib/api/mod.ts';
import { NODE_SOCKET_CLOSE } from '../../../../lib/api/node-socket.ts';
import { accessOfUser } from '../../../../lib/auth/member-gids.ts';
import { PG_URL, pgTestContext } from '../../../../testing/gates.ts';
import { captureTime, createTestContext, ShellClient, testCommands } from '../../../../testing/mod.ts';
import type { SystemTestOptions } from '../../../../testing/system-test-harness.ts';
import type { SessionAttrs } from '../../../../vfs/types/session.ts';

const FAMILY = 7500;
const HIDDEN = 7501;

/** Deno's `WebSocket`, which takes the handshake's headers; the DOM's declaration hides the option. */
const WebSocketWithHeaders = WebSocket as unknown as new (url: string, options: { headers: HeadersInit }) => WebSocket;

/** A file a response takes several reads to send, so it is still under way when a group goes off. */
const BIG = 32 * 1024 * 1024;

/** What hides a node from everyone but the private group's members while the group is on. */
const MAKE_PRIVATE = `access-set --group hidden --mode 0070 -b --drop-links --pin`;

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
  const page = async (username: string, access?: Access) => {
    const session = await testCtx.harness.createHttpSession({ ...access ?? await accessOf(username), sid: crypto.randomUUID() });
    const shell = await ShellClient.connect(baseUrl, session.cookie);
    shells.push(shell);
    return { ...session, shell };
  };

  try {
    await t.step('setup: a family, a private group, and an album with a photo in it', async () => {
      await cmd.shouldSucceed(`group-create family --gid ${FAMILY} && group-create hidden --gid ${HIDDEN} --private`);
      for (const name of ['anna', 'bo', 'cecilia']) {
        await cmd.shouldSucceed(`user-create ${name} && user-passwd ${name} --new-password hunter2`);
      }
      await cmd.shouldSucceed('group-add-member family anna && group-add-member family bo && group-add-member family cecilia');
      await cmd.shouldSucceed('group-add-member hidden anna --admin && group-add-member hidden bo');
      await cmd.shouldSucceed('mkdir -p /share && chmod 0755 /share');
      await cmd.shouldSucceed('mkdir /share/album /share/other && chown anna:family /share/album /share/other && chmod 0770 /share/album /share/other');
      for (const name of ['beach.jpg', 'secret.jpg']) {
        await cmd.shouldSucceed(`echo ${name} > /share/album/${name} && chown anna:family /share/album/${name} && chmod 0660 /share/album/${name}`);
        await vfs.update(ADMIN_ACCESS, `/share/album/${name}`, { attrs: { mimetype: 'image/jpeg', ...captureTime('2001-05-01T10:00:00') } });
      }
      // The same photo in a second album, before it is made private.
      await cmd.shouldSucceed('ln /share/album/secret.jpg /share/other/secret.jpg');
    });

    await t.step('a private group is off at sign-in, and listed as private', async () => {
      const anna = await accessOf('anna');
      assertFalse(anna.gids.includes(HIDDEN));
      assertEquals([anna.privateGids, anna.adminGids], [[HIDDEN], undefined]);
      assert(anna.gids.includes(FAMILY));
      const shell = await signIn('anna');
      assertEquals((await shell.execJson<Whoami>('user-whoami')).privateGids, [HIDDEN]);
      assertEquals(await shell.execJson<PrivateGroupUse[]>('group-use'), [{ groupname: 'hidden', gid: HIDDEN, on: false }]);
      assertEquals((await shell.execJson<GroupInfo>('group-info hidden')).private, true);
      assertEquals((await admin.execJson<GroupEntry[]>('user-groups anna')).find((group) => group.groupname === 'hidden')?.private, true);
      assertEquals(await (await signIn('cecilia')).execJson<PrivateGroupUse[]>('group-use'), []);
    });

    await t.step('the owner makes a photo private with the group off, and then sees it no more', async () => {
      const anna = await signIn('anna');
      const made = await anna.execJson<AccessSetResult>(`${MAKE_PRIVATE} /share/album/secret.jpg`);
      assertEquals([made.updated, made.failed], [1, 0]);
      const node = await vfs.get(ADMIN_ACCESS, '/share/album/secret.jpg');
      assertEquals([node.props.gid, node.props.mode, node.props.acl ?? []], [HIDDEN, 0o070, []]);
      assertFalse(await reads(anna, '/share/album/secret.jpg'));
      assert(await reads(anna, '/share/album/beach.jpg'));
      // Changing it takes write, which the group gives only while it is on.
      await fails(anna, 'access-set --group family --mode 0660 /share/album/secret.jpg', 'denied');
      await fails(anna, 'chmod 0600 /share/album/secret.jpg', 'denied');
    });

    await t.step('nobody sees it through another path, in search or by id while the group is off', async () => {
      for (const name of ['anna', 'bo', 'cecilia']) {
        const shell = await signIn(name);
        assertFalse(await reads(shell, '/share/other/secret.jpg'), `${name} reads the hard link`);
        const found = await shell.execJson<SearchResponse>('search --within /share');
        assertEquals(found.results.map((hit) => hit.path.split('/').pop()).sort(), ['beach.jpg'], `${name}'s search`);
        const id = (await vfs.get(ADMIN_ACCESS, '/share/album/secret.jpg')).id;
        const access = await accessOf(name);
        for (const entry of await vfs.resolveId(access, id).catch(() => [])) {
          assertFalse(verifyAccess(access, (await vfs.get(ADMIN_ACCESS, entry.absPath)).props, 'r'), `${name} reads ${entry.absPath} by id`);
        }
      }
    });

    await t.step('the owner turns the group on with the password, sees it everywhere, and off again', async () => {
      const anna = await signIn('anna');
      const as = testCommands(anna);
      await fails(anna, 'group-use hidden --password=wrong', 'authentication failed');
      assertFalse(await reads(anna, '/share/album/secret.jpg'));
      assertEquals((await anna.exec('group-use hidden --password=-', { stdin: 'hunter2' })).success, true);
      assert(await reads(anna, '/share/album/secret.jpg'));
      assert(await reads(anna, '/share/other/secret.jpg'));
      const who = await anna.execJson<Whoami>('user-whoami');
      assert(who.gids.includes(HIDDEN));
      // Her admin role in the group comes with it.
      assertEquals(who.adminGids, [HIDDEN]);
      const found = (await anna.execJson<SearchResponse>('search --within /share')).results.map((hit) => hit.path.split('/').pop());
      assertEquals([...new Set(found)].sort(), ['beach.jpg', 'secret.jpg']);
      assertEquals(await anna.execJson<PrivateGroupUse[]>('group-use'), [{ groupname: 'hidden', gid: HIDDEN, on: true }]);
      // Another shell of hers stays as it signed in.
      assertFalse(await reads(await signIn('anna'), '/share/album/secret.jpg'));
      await as.shouldSucceed('group-use --off hidden');
      assertFalse(await reads(anna, '/share/album/secret.jpg'));
      const log = await admin.execJson<{ event: string; path?: string }[]>('access-log --event group-on --event group-on-failed');
      assertEquals(log.slice(0, 2).map((entry) => [entry.event, entry.path]), [['group-on', '/etc/groups/hidden'], ['group-on-failed', '/etc/groups/hidden']]);
    });

    await t.step('turning it off in a shell kills what runs there with it on, and nothing in another shell', async () => {
      const { uid } = await accessOf('anna');
      const sleeping = () =>
        cem.states().filter((state) => state.state === 'running' && state.opts?.access.uid === uid && state.name === 'sleep').map((state) => state.opts!.args[0]).sort();
      const anna = await signIn('anna');
      const other = await signIn('anna');
      const as = testCommands(anna);
      await as.shouldSucceed('sleep 300 &');
      await as.shouldSucceed('group-use hidden --password=hunter2');
      await as.shouldSucceed('sleep 301 &');
      await as.shouldSucceed('{ sleep 302; } & disown');
      await testCommands(other).shouldSucceed('group-use hidden --password=hunter2');
      await testCommands(other).shouldSucceed('sleep 303 &');
      assertEquals(sleeping(), ['300', '301', '302', '303']);
      // The command that turns it off is spared: it answers.
      assertEquals((await anna.execJson<PrivateGroupUse>('group-use --off hidden')).on, false);
      assertEquals(sleeping(), ['300', '303']);
      assert(await reads(other, '/share/album/secret.jpg'));
      await testCommands(other).shouldSucceed('group-use --off hidden');
      assertEquals(sleeping(), ['300']);
    });

    await t.step('another member sees it only while the group is on; someone outside never', async () => {
      const bo = await signIn('bo');
      assertFalse(await reads(bo, '/share/album/secret.jpg'));
      await testCommands(bo).shouldSucceed('group-use hidden --password=hunter2');
      assert(await reads(bo, '/share/album/secret.jpg'));
      assertEquals((await bo.execJson<Whoami>('user-whoami')).adminGids, []);
      const cecilia = await signIn('cecilia');
      await fails(cecilia, 'group-use hidden --password=hunter2', "cecilia is not in the group 'hidden'");
      await fails(cecilia, 'group-use family --password=hunter2', "'family' is not a private group");
      assertFalse(await reads(cecilia, '/share/album/secret.jpg'));
      // Nobody but a member puts a node into the group, off or on.
      await fails(cecilia, `${MAKE_PRIVATE} /share/album/beach.jpg`, 'denied');
    });

    await t.step('access-info says who sees it only while the group is on', async () => {
      const info = await admin.execJson<AccessInfo>('access-info /share/album/secret.jpg');
      const row = (name: string) => info.effective.find((entry) => entry.username === name);
      assertEquals([row('anna')?.level, row('anna')?.via, row('anna')?.viaGroup, row('anna')?.whileOn], ['edit', 'group', 'hidden', 'hidden']);
      assertEquals([row('bo')?.level, row('bo')?.whileOn], ['edit', 'hidden']);
      assertEquals(row('cecilia'), undefined);
      assertEquals(info.grants.find((grant) => grant.name === 'hidden')?.private, true);
      assertEquals(info.groups.find((group) => group.groupname === 'hidden')?.private, true);
      const beach = await admin.execJson<AccessInfo>('access-info /share/album/beach.jpg');
      assertEquals(beach.effective.find((entry) => entry.username === 'bo')?.whileOn, undefined);
    });

    await t.step('sharing every exception like the album leaves private media alone, which access-info names', async () => {
      await cmd.shouldSucceed('echo pier > /share/album/pier.jpg && chown anna:family /share/album/pier.jpg && access-set /share/album/pier.jpg --mode 0600 --pin');
      const info = await admin.execJson<AccessInfo>('access-info /share/album');
      const exception = (name: string) => info.exceptions.find((each) => each.name === name);
      assertEquals([exception('secret.jpg')?.privateIn, exception('pier.jpg')?.privateIn], ['hidden', undefined]);
      const result = await admin.execJson<AccessSetResult>('access-set /share/album --pinned-below --reference /share/album --unpin');
      assertEquals([result.updated, result.failed], [1, 0]);
      const secret = await vfs.get(ADMIN_ACCESS, '/share/album/secret.jpg');
      assertEquals([secret.props.gid, secret.props.mode], [HIDDEN, 0o070]);
      const pier = await vfs.get(ADMIN_ACCESS, '/share/album/pier.jpg');
      assertEquals([pier.props.gid, pier.props.mode], [FAMILY, 0o770]);
      await cmd.shouldSucceed('rm /share/album/pier.jpg');
    });

    await t.step('turning it off for the session reaches every shell, page, node socket and response of it', async () => {
      const stream = await vfs.create(ADMIN_ACCESS, 'stream', '/share/album', 'diary', { props: { uid: 0, gid: HIDDEN, mode: 0o070 } });
      await vfs.create(ADMIN_ACCESS, 'stream', '/share/album', 'news', { props: { uid: 0, gid: FAMILY, mode: 0o070 } });
      assert(stream);
      const anna = await accessOf('anna');
      const on = { ...anna, gids: [...anna.gids, HIDDEN], adminGids: [HIDDEN] };
      const first = await page('anna', on);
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

      // Downloads, a stream read over HTTP and an archive under way, each started with the group on.
      for (const [name, gid] of [['film.mp4', HIDDEN], ['home.mp4', FAMILY]] as const) {
        await vfs.create(ADMIN_ACCESS, 'file', '/share/album', name, { props: { uid: 0, gid, mode: 0o070 } });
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

      const off = await first.shell.execJson<PrivateGroupUse & { handover?: string }>('group-use --off --session hidden');
      assertEquals(off.on, false);
      assert(off.handover);
      assertEquals((await diary.closed).code, NODE_SOCKET_CLOSE.forbidden);
      assertEquals(news.ws.readyState, WebSocket.OPEN);
      news.ws.close();
      await news.closed;
      assertEquals([await film(), await range(), await zip(), await watched], ['cut', 'cut', 'cut', 'cut']);
      clearTimeout(timer);
      // What it reads without the group goes on to its end.
      assertEquals(await home(), BIG);
      assertFalse(await reads(second, '/share/album/secret.jpg'));
      assertFalse(await reads(first.shell, '/share/album/secret.jpg'));
      const stored = storedAccess((await vfs.get<SessionAttrs>(ADMIN_ACCESS, first.sessionPath)).attrs.access);
      assertEquals([stored.gids.includes(HIDDEN), stored.privateGids, stored.adminGids], [false, [HIDDEN], undefined]);
    });

    await t.step('signing the session out cuts what it read through a private group', async () => {
      const anna = await accessOf('anna');
      const { cookie, shell } = await page('anna', { ...anna, gids: [...anna.gids, HIDDEN] });
      const res = await fetch(`${baseUrl}/file/share/album/diary`, { headers: { cookie } });
      assertEquals(res.status, 200);
      const watched = res.body!.getReader().read().then(() => 'read', () => 'cut');
      await testCommands(shell).shouldSucceed('logout --session');
      assertEquals(await watched, 'cut');
    });

    await t.step('turning it on for the session turns it on in its open shells, under a new secret', async () => {
      const { shell, sessionPath } = await page('bo');
      const before = (await vfs.get<SessionAttrs>(ADMIN_ACCESS, sessionPath)).attrs.secret;
      const { handover } = await shell.execJson<PrivateGroupUse & { handover?: string }>('group-use --session hidden --password=hunter2');
      const after = await vfs.get<SessionAttrs>(ADMIN_ACCESS, sessionPath);
      assert(after.attrs.secret !== before && after.attrs.handover?.token === handover);
      assert(storedAccess(after.attrs.access).gids.includes(HIDDEN));
      assert(await reads(shell, '/share/album/secret.jpg'));
    });

    await t.step('leaving the group turns it off at once, in shells and sessions', async () => {
      const bo = await signIn('bo');
      await testCommands(bo).shouldSucceed('group-use hidden --password=hunter2');
      assert(await reads(bo, '/share/album/secret.jpg'));
      const { shell, sessionPath } = await page('bo');
      await testCommands(shell).shouldSucceed('group-use --session hidden --password=hunter2');
      await cmd.shouldSucceed('group-remove-member hidden bo');
      assertFalse(await reads(bo, '/share/album/secret.jpg'));
      assertFalse(await reads(shell, '/share/album/secret.jpg'));
      const stored = storedAccess((await vfs.get<SessionAttrs>(ADMIN_ACCESS, sessionPath)).attrs.access);
      assertEquals([stored.gids.includes(HIDDEN), stored.privateGids], [false, undefined]);
      assertEquals((await bo.execJson<Whoami>('user-whoami')).privateGids, []);
      await fails(bo, 'group-use hidden --password=hunter2', "bo is not in the group 'hidden'");
      // Nor does a node go into it any more.
      await fails(bo, `${MAKE_PRIVATE} /share/album/beach.jpg`, 'denied');
    });

    await t.step('a group made private leaves open sign-ins at once; made ordinary, it is on in them', async () => {
      const cecilia = await signIn('cecilia');
      assert(await reads(cecilia, '/share/album/beach.jpg'));
      await cmd.shouldSucceed('group-update family --private');
      assertFalse(await reads(cecilia, '/share/album/beach.jpg'));
      assertEquals((await cecilia.execJson<Whoami>('user-whoami')).privateGids, [FAMILY]);
      assertEquals((await accessOf('cecilia')).privateGids, [FAMILY]);
      await cmd.shouldSucceed('group-update family --no-private');
      assert(await reads(cecilia, '/share/album/beach.jpg'));
      assertEquals((await cecilia.execJson<Whoami>('user-whoami')).privateGids, []);
    });

    await t.step('a group made at boot, a feature group or a primary group is never private', async () => {
      for (const group of ['users', 'sudo', 'ssh', 'devices']) {
        await cmd.shouldFailWith(`group-update ${group} --private`, `'${group}' cannot be private`);
      }
      await cmd.shouldFailWith('group-update anna --private', "it is the primary group of 'anna'");
      await cmd.shouldFailWith('user-set-primary-group bo hidden', "'hidden' is a private group, which is never anyone's primary group");
      await cmd.shouldSucceed('group-create dora --private');
      await cmd.shouldFailWith('user-create dora', "'dora' is a private group");
    });

    await t.step('a stored session keeps its private gids, and none of a malformed list', () => {
      assertEquals(storedAccess({ uid: 3, gid: 3, gids: [3], privateGids: [HIDDEN, 'x'] }).privateGids, [HIDDEN]);
      assertEquals(storedAccess({ uid: 3, gid: 3, gids: [3], privateGids: 'x' }).privateGids, undefined);
    });
  } finally {
    for (const shell of shells) shell.close();
    admin.close();
    await testCtx.teardown();
  }
};

Deno.test({ name: 'private groups: memory store', sanitizeResources: false, sanitizeOps: false }, scenario({}));

Deno.test({ name: 'private groups: PostgreSQL', ignore: !PG_URL, sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const pg = pgTestContext();
  try {
    await scenario({ pg: { pool: pg.pool, prefix: pg.prefix } })(t);
  } finally {
    await pg.teardown();
  }
});
