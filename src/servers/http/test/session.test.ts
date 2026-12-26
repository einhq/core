/**
 * HTTP session handling: cookie validation, expiry, lastActivity and
 * guest session issuance.
 */

import { PIPELINES_PATH, SESSIONS_PATH } from '../../../lib/paths.ts';
import { assertEquals, assertRejects } from '@std/assert';
import { ADMIN_ACCESS, GUEST_GID, GUEST_UID, LINK_UID_BASE } from '../../../lib/access/mod.ts';
import { ShellClient, SystemTestHarness } from '../../../testing/mod.ts';
import { NODE_TYPE_DIRECTORY } from '../../../vfs/types/directory.ts';
import { type FileAttrs, NODE_TYPE_FILE } from '../../../vfs/types/file.ts';
import { NODE_TYPE_SESSION, type SessionAttrs } from '../../../vfs/types/session.ts';
import { SESSION_ACTIVITY_FLOOR_MS } from '../session.ts';
import { VISITOR_SOCKETS_PER_ADDRESS } from '../ws/open-sockets.ts';
import { PATIENCE_MS } from '../../../testing/patience.ts';

// The server starts with a lifetime no settings file holds, as after `config unset`: it goes by the files.
const harness = new SystemTestHarness({ ssh: false, env: { CFG_SESSION_MAX_AGE_SEC: '4321' } });

/**
 * What a browser sends when it navigates. `Sec-Fetch-*` is deliberately absent:
 * browsers attach it only to potentially trustworthy origins, so over plain
 * HTTP the `Accept` preference is all a real navigation carries.
 */
const NAVIGATION = { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' };

Deno.test({
  name: 'HTTP sessions',
  sanitizeResources: false,
  sanitizeOps: false,
}, async (t) => {
  const { baseUrl, vfs } = await harness.start();
  const { cookie, sessionPath } = await harness.createHttpSession();

  // A file to probe with
  const shell = await harness.createShellClient();
  await shell.exec('mkfile /tmp/probe.txt');
  await shell.exec('echo "probe" > /tmp/probe.txt');
  shell.close();

  try {
    const lastActivity = async () => (await vfs.get<SessionAttrs>(ADMIN_ACCESS, sessionPath)).attrs.lastActivity;
    const probe = async () => {
      const res = await fetch(`${baseUrl}/file/tmp/probe.txt`, { headers: { cookie } });
      assertEquals(res.status, 200);
      await res.arrayBuffer();
      return res;
    };

    await t.step('valid cookie reuses the session and bumps an idle lastActivity', async () => {
      const before = Date.now() - SESSION_ACTIVITY_FLOOR_MS - 1000;
      await vfs.update<SessionAttrs>(ADMIN_ACCESS, sessionPath, { attrs: { lastActivity: before } });

      const res = await probe();

      // No new cookie issued
      assertEquals(res.headers.get('set-cookie'), null);
      assertEquals(await lastActivity() > before, true);
    });

    await t.step('a session active within the floor is not written again', async () => {
      const before = Date.now() - 1000;
      await vfs.update<SessionAttrs>(ADMIN_ACCESS, sessionPath, { attrs: { lastActivity: before } });

      await probe();

      assertEquals(await lastActivity(), before);
    });

    await t.step('wrong secret is rejected and falls back to guest', async () => {
      const badCookie = cookie.replace(/=(.*)\.(.*)$/, '=$1.wrongsecret');
      const before = (await vfs.children(ADMIN_ACCESS, SESSIONS_PATH)).length;

      const res = await fetch(`${baseUrl}/file/tmp/probe.txt`, { headers: { cookie: badCookie } });
      // Answered as the guest, whom a closed archive refuses `/file`.
      assertEquals(res.status, 401);
      await res.arrayBuffer();

      // An asset fetch answers as a guest rather than minting a session the
      // client may never present again.
      assertEquals(res.headers.get('set-cookie'), null);
      assertEquals((await vfs.children(ADMIN_ACCESS, SESSIONS_PATH)).length, before);

      // The original session is untouched
      const original = await vfs.get<SessionAttrs>(ADMIN_ACCESS, sessionPath);
      assertEquals(typeof original.attrs.secret, 'string');
    });

    await t.step('expired session is rejected', async () => {
      const { cookie: expiredCookie, sessionPath: expiredPath } = await harness.createHttpSession();
      await vfs.update<SessionAttrs>(ADMIN_ACCESS, expiredPath, { attrs: { expired: true } });

      const res = await fetch(`${baseUrl}/file/tmp/probe.txt`, { headers: { cookie: expiredCookie } });
      // Answered as the guest, whom a closed archive refuses `/file`.
      assertEquals(res.status, 401);
      await res.arrayBuffer();
      assertEquals(res.headers.get('set-cookie'), null);
    });

    await t.step('a navigation to the SPA document issues a cookie and writes nothing', async () => {
      // The document has to exist: a 404 is thrown before the response is built,
      // so responseHeaders (and the cookie) never reach the client.
      await vfs.create(ADMIN_ACCESS, NODE_TYPE_DIRECTORY, '/', 'default');
      const body = new TextEncoder().encode('<html></html>');
      await vfs.create<FileAttrs>(ADMIN_ACCESS, NODE_TYPE_FILE, '/default', 'index.html', {
        attrs: { name: 'index.html', mimetype: 'text/html', size: body.length },
      });
      const fh = await vfs.open(ADMIN_ACCESS, '/default/index.html', { mode: 'w' });
      try {
        await fh.write(body);
      } finally {
        await fh.close();
      }

      const before = (await vfs.children(ADMIN_ACCESS, SESSIONS_PATH)).length;

      const res = await fetch(`${baseUrl}/`, { headers: NAVIGATION });
      await res.arrayBuffer();

      const setCookie = res.headers.get('set-cookie') ?? '';
      assertEquals(setCookie.includes('ein-test='), true, 'document did not issue a session cookie');
      assertEquals((await vfs.children(ADMIN_ACCESS, SESSIONS_PATH)).length, before);
    });

    await t.step("the guest's session is written by its first socket and dropped with its last", async () => {
      const res = await fetch(`${baseUrl}/`, { headers: NAVIGATION });
      await res.arrayBuffer();
      const guestCookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
      const guestPath = `${SESSIONS_PATH}/session-${guestCookie.split('=')[1].split('.')[0]}`;

      // Navigating again keeps the cookie of the session not written yet.
      const again = await fetch(`${baseUrl}/timeline`, { headers: { ...NAVIGATION, cookie: guestCookie } });
      await again.arrayBuffer();
      assertEquals((again.headers.get('set-cookie') ?? '').startsWith(`${guestCookie};`), true, again.headers.get('set-cookie') ?? '');
      assertEquals(await vfs.exists(ADMIN_ACCESS, guestPath), false);

      const first = await ShellClient.connect(baseUrl, guestCookie);
      const second = await ShellClient.connect(baseUrl, guestCookie);
      // The guest's shell answers once open; the guest has no account to name.
      await first.exec('user-whoami');
      await second.exec('user-whoami');
      assertEquals((await vfs.get<SessionAttrs>(ADMIN_ACCESS, guestPath)).attrs.access.uid, GUEST_UID);

      first.close();
      await first.closed;
      await new Promise((r) => setTimeout(r, 200));
      assertEquals(await vfs.exists(ADMIN_ACCESS, guestPath), true, 'dropped while a socket of it was open');

      second.close();
      await second.closed;
      for (const end = Date.now() + PATIENCE_MS; Date.now() < end && await vfs.exists(ADMIN_ACCESS, guestPath);) await new Promise((r) => setTimeout(r, 50));
      assertEquals(await vfs.exists(ADMIN_ACCESS, guestPath), false);

      // The browser still holds the cookie: its next socket writes the session again, and a
      // sign-in there keeps it past the socket.
      const third = await ShellClient.connect(baseUrl, guestCookie);
      assertEquals((await third.exec('login --session admin admin')).success, true);
      third.close();
      await third.closed;
      await new Promise((r) => setTimeout(r, 200));
      assertEquals((await vfs.get<SessionAttrs>(ADMIN_ACCESS, guestPath)).attrs.access.uid === GUEST_UID, false);
    });

    await t.step('visitors hold so many sockets from one address, and someone signed in is not counted', async () => {
      const visitors: ShellClient[] = [];
      try {
        for (let i = 0; i < VISITOR_SOCKETS_PER_ADDRESS; i++) visitors.push(await ShellClient.connect(baseUrl));
        await assertRejects(() => ShellClient.connect(baseUrl));
        const refused = await fetch(`${baseUrl}/__shell`, {
          headers: { upgrade: 'websocket', connection: 'upgrade', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' },
        });
        await refused.arrayBuffer();
        assertEquals(refused.status, 429);

        const member = await ShellClient.connect(baseUrl, cookie);
        assertEquals((await member.exec('true')).success, true);
        member.close();
        await member.closed;
      } finally {
        for (const visitor of visitors) visitor.close();
        await Promise.all(visitors.map((visitor) => visitor.closed));
      }
      // Room again once they closed.
      const after = await ShellClient.connect(baseUrl);
      after.close();
      await after.closed;
    });

    await t.step('a cookie this server could not have made names no session to write', async () => {
      const before = (await vfs.children(ADMIN_ACCESS, SESSIONS_PATH)).length;
      const client = await ShellClient.connect(baseUrl, 'ein-test=chosen.byclient');
      await client.exec('user-whoami');
      assertEquals(await vfs.exists(ADMIN_ACCESS, `${SESSIONS_PATH}/session-chosen`), false);
      client.close();
      await client.closed;
      for (const end = Date.now() + PATIENCE_MS; Date.now() < end && (await vfs.children(ADMIN_ACCESS, SESSIONS_PATH)).length > before;) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assertEquals((await vfs.children(ADMIN_ACCESS, SESSIONS_PATH)).length, before);
    });

    await t.step('the cookie is scoped to the whole site, not to the URL that minted it', async () => {
      // Without an explicit Path the browser derives one from the request URI,
      // so an entry on a nested route would scope the cookie to that subtree and
      // the shell WebSocket at /__shell would never see it.
      for (const path of ['/', '/timeline', `${PIPELINES_PATH}/media-describe/01ABC`]) {
        const res = await fetch(`${baseUrl}${path}`, { headers: NAVIGATION });
        await res.arrayBuffer();

        const setCookie = res.headers.get('set-cookie') ?? '';
        assertEquals(setCookie.includes('ein-test='), true, `${path} issued no cookie`);
        assertEquals(setCookie.includes('Path=/;') || setCookie.endsWith('Path=/'), true, `${path} scoped the cookie to ${setCookie}`);
      }
    });

    await t.step('the document re-stamps the cookie of a session it already knows', async () => {
      // Every navigation re-stamps the cookie, so a session in daily use does
      // not expire one cookie lifetime after it was first minted.
      const before = (await vfs.children(ADMIN_ACCESS, SESSIONS_PATH)).length;

      const res = await fetch(`${baseUrl}/`, { headers: { ...NAVIGATION, cookie } });
      await res.arrayBuffer();

      const setCookie = res.headers.get('set-cookie') ?? '';
      assertEquals(setCookie.includes(cookie.split('=')[1].split('.')[0]), true, 'document did not re-issue the presented cookie');
      assertEquals(setCookie.includes('Max-Age=86400'), true, setCookie);
      // Re-stamping must not mint anything.
      assertEquals((await vfs.children(ADMIN_ACCESS, SESSIONS_PATH)).length, before);
    });

    await t.step('while the settings cannot be read a session goes on, and none is made with the default lifetimes', async () => {
      const usual = await fetch(`${baseUrl}/`, { headers: { ...NAVIGATION, cookie } });
      await usual.body?.cancel();
      assertEquals(usual.headers.has('set-cookie'), true);
      // A write, so that nothing read before is kept
      const change = await harness.createShellClient();
      await change.exec('config set CFG_SESSION_EXPIRES_SEC 3700');
      change.close();
      const open = vfs.open;
      vfs.open = ((...args: Parameters<typeof open>) => args[1] === '/etc/config' ? Promise.reject(new Error('connection terminated')) : open.apply(vfs, args)) as typeof open;
      try {
        const known = await fetch(`${baseUrl}/`, { headers: { ...NAVIGATION, cookie } });
        await known.body?.cancel();
        assertEquals([known.status, known.headers.get('set-cookie')], [usual.status, null]);
        const fresh = await fetch(`${baseUrl}/`, { headers: NAVIGATION });
        await fresh.body?.cancel();
        assertEquals([fresh.status, fresh.headers.get('set-cookie')], [500, null]);
      } finally {
        vfs.open = open;
      }
      const again = await fetch(`${baseUrl}/`, { headers: { ...NAVIGATION, cookie } });
      await again.body?.cancel();
      assertEquals(again.headers.has('set-cookie'), true);
      const reset = await harness.createShellClient();
      await reset.exec('config unset CFG_SESSION_EXPIRES_SEC');
      reset.close();
    });

    await t.step('while the session cannot be read its requests fail, and the browser keeps its cookie', async () => {
      const ask = async (path: string, init: RequestInit = {}) => {
        const answer = await fetch(`${baseUrl}${path}`, init);
        await answer.body?.cancel();
        return [answer.status, answer.headers.get('set-cookie')];
      };
      const token = 'B'.repeat(22);
      await vfs.update<SessionAttrs>(ADMIN_ACCESS, sessionPath, { attrs: { handover: { token, expiresAt: Date.now() + PATIENCE_MS } } });
      const handover = { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ handover: token }) };
      const sessions = async () => (await vfs.children(ADMIN_ACCESS, SESSIONS_PATH)).map((entry) => entry.name);
      const before = await sessions();
      const get = vfs.get;
      vfs.get = ((...args: Parameters<typeof get>) => args[1] === sessionPath ? Promise.reject(new Error('connection terminated')) : get.apply(vfs, args)) as typeof get;
      try {
        assertEquals(await ask('/', { headers: { ...NAVIGATION, cookie } }), [500, null]);
        assertEquals(await ask('/file/tmp/probe.txt', { headers: { cookie } }), [500, null]);
        assertEquals(await ask('/__session', { headers: { cookie } }), [500, null], 'a 401 would send the page to sign in');
        assertEquals(await ask('/__session', handover), [500, null]);
        await assertRejects(() => ShellClient.connect(baseUrl, cookie));
      } finally {
        vfs.get = get;
      }
      // An earlier step's sockets may still be dropping theirs
      assertEquals((await sessions()).filter((name) => !before.includes(name)), []);
      assertEquals((await ask('/__session', { headers: { cookie } }))[0], 204);
      assertEquals((await ask('/__session', handover))[0], 204, 'the handover was not spent');
    });

    await t.step('a cookie whose name is a path names no session', async () => {
      const [name, value] = cookie.split('=');
      const [id, secret] = value.split('.');
      const answer = await fetch(`${baseUrl}/__session`, { headers: { cookie: `${name}=x/../session-${id}.${secret}` } });
      await answer.body?.cancel();
      assertEquals(answer.status, 401);
    });

    await t.step('the lifetimes follow the settings from the next navigation', async () => {
      const admin = await harness.createShellClient();
      try {
        await admin.exec('config set CFG_SESSION_MAX_AGE_SEC 3600 && config set CFG_SESSION_EXPIRES_SEC 600');

        const known = await fetch(`${baseUrl}/`, { headers: { ...NAVIGATION, cookie } });
        await known.arrayBuffer();
        assertEquals((known.headers.get('set-cookie') ?? '').includes('Max-Age=3600'), true, known.headers.get('set-cookie') ?? '');

        const fresh = await fetch(`${baseUrl}/`, { headers: NAVIGATION });
        await fresh.arrayBuffer();
        const setCookie = fresh.headers.get('set-cookie') ?? '';
        assertEquals(setCookie.includes('Max-Age=3600'), true, setCookie);
        const name = setCookie.match(/ein-test=([^.]+)\./)![1];
        const socket = await ShellClient.connect(baseUrl, setCookie.split(';')[0]);
        try {
          await socket.exec('user-whoami');
          const session = await vfs.get<SessionAttrs>(ADMIN_ACCESS, `${SESSIONS_PATH}/session-${name}`);
          assertEquals(session.attrs.expiresSec, 600);
        } finally {
          socket.close();
          await socket.closed;
        }
      } finally {
        await admin.exec('config unset CFG_SESSION_MAX_AGE_SEC && config unset CFG_SESSION_EXPIRES_SEC');
        admin.close();
      }
    });

    await t.step("a session holding a share link keeps its cookie as long as a link's session lasts, never past the link", async () => {
      const LINK = LINK_UID_BASE + 9;
      const maxAge = async (link: { id: string; uid: number; expiresAt?: number }) => {
        const { cookie: held } = await harness.createHttpSession({ uid: LINK, gid: LINK, gids: [], link });
        const res = await fetch(`${baseUrl}/`, { headers: { ...NAVIGATION, cookie: held } });
        await res.arrayBuffer();
        return Number((res.headers.get('set-cookie') ?? '').match(/Max-Age=(\d+)/)?.[1]);
      };
      // A screen showing a dashboard is rarely reloaded: thirty days unless the settings say otherwise.
      assertEquals(await maxAge({ id: 'k9', uid: LINK }), 2592000);
      const left = await maxAge({ id: 'k8', uid: LINK, expiresAt: Date.now() + 3_600_000 });
      assertEquals(left > 3500 && left <= 3600, true, String(left));
    });

    await t.step('the cookie is Secure only when a proxy reports HTTPS', async () => {
      const cases: [Record<string, string>, boolean][] = [
        [{}, false],
        [{ 'x-forwarded-proto': 'http' }, false],
        [{ 'x-forwarded-proto': 'https' }, true],
        [{ 'x-forwarded-proto': 'https, http' }, true],
        [{ 'x-forwarded-proto': 'wss' }, true],
        [{ 'x-forwarded-proto': 'ws' }, false],
        [{ forwarded: 'for=192.0.2.1;proto=https;host=ein.example' }, true],
        [{ forwarded: 'for=192.0.2.1;proto=http' }, false],
        [{ forwarded: 'for=192.0.2.1;proto=wss' }, true],
      ];
      for (const [headers, secure] of cases) {
        const res = await fetch(`${baseUrl}/`, { headers: { ...NAVIGATION, ...headers } });
        await res.arrayBuffer();

        const setCookie = res.headers.get('set-cookie') ?? '';
        assertEquals(setCookie.includes('ein-test='), true, JSON.stringify(headers));
        assertEquals(/; Secure(;|$)/.test(setCookie), secure, `${JSON.stringify(headers)}: ${setCookie}`);
      }
    });

    await t.step('a navigation to a client-side route issues a cookie', async () => {
      // No such path in the vhost, so this is the SPA fallback — and it is the
      // case the fallback exists for: a browser opening /timeline directly.
      const before = (await vfs.children(ADMIN_ACCESS, SESSIONS_PATH)).length;

      const res = await fetch(`${baseUrl}/timeline`, { headers: NAVIGATION });
      assertEquals(res.status, 200);
      assertEquals(await res.text(), '<html></html>');

      assertEquals((res.headers.get('set-cookie') ?? '').includes('ein-test='), true);
      assertEquals((await vfs.children(ADMIN_ACCESS, SESSIONS_PATH)).length, before);
    });

    await t.step('the SPA fallback mints nothing for a non-navigation', async () => {
      // Stale bookmarks, missing assets and scanners all land on the fallback,
      // and none of them will ever present the cookie back.
      const before = (await vfs.children(ADMIN_ACCESS, SESSIONS_PATH)).length;

      const probes: { path: string; headers: Record<string, string> }[] = [
        { path: '/wp-login.php', headers: {} },
        { path: '/assets/gone.js', headers: { accept: '*/*' } },
        { path: '/img/gone.png', headers: { accept: 'image/avif,image/webp,*/*;q=0.8' } },
        // Sec-Fetch-Mode is authoritative when the browser sends it: an in-page
        // fetch() for a missing endpoint says text/html and is still no navigation.
        { path: '/api/gone', headers: { accept: 'text/html', 'sec-fetch-mode': 'cors' } },
      ];

      for (const probe of probes) {
        const res = await fetch(`${baseUrl}${probe.path}`, { headers: probe.headers });
        assertEquals(res.status, 200, probe.path);
        // Still the SPA document, just without a session behind it
        assertEquals(await res.text(), '<html></html>', probe.path);
        assertEquals(res.headers.get('set-cookie'), null, probe.path);
      }

      assertEquals((await vfs.children(ADMIN_ACCESS, SESSIONS_PATH)).length, before);
    });

    await t.step('Sec-Fetch-Mode: navigate issues a cookie on its own', async () => {
      // A trustworthy origin sends the header and an Accept the fallback would
      // reject on its own; the header decides.
      const before = (await vfs.children(ADMIN_ACCESS, SESSIONS_PATH)).length;

      const res = await fetch(`${baseUrl}/gone`, { headers: { accept: '*/*', 'sec-fetch-mode': 'navigate' } });
      await res.arrayBuffer();

      assertEquals((res.headers.get('set-cookie') ?? '').includes('ein-test='), true);
      assertEquals((await vfs.children(ADMIN_ACCESS, SESSIONS_PATH)).length, before);
    });

    await t.step('HEAD serves the SPA document headers without a body', async () => {
      const res = await fetch(`${baseUrl}/`, { method: 'HEAD', headers: { cookie } });

      assertEquals(res.status, 200);
      assertEquals(res.headers.get('content-type'), 'text/html');
      assertEquals(res.headers.get('content-length'), '13');
      assertEquals((await res.arrayBuffer()).byteLength, 0);
    });

    await t.step('anonymous asset and write requests create nothing', async () => {
      const before = (await vfs.children(ADMIN_ACCESS, SESSIONS_PATH)).length;

      for (let i = 0; i < 5; i++) {
        await (await fetch(`${baseUrl}/file/tmp/probe.txt`)).arrayBuffer();
      }
      const put = await fetch(`${baseUrl}/file/tmp/anon.txt`, { method: 'PUT', body: 'x' });
      await put.arrayBuffer();

      assertEquals((await vfs.children(ADMIN_ACCESS, SESSIONS_PATH)).length, before);
    });

    await t.step('a WebSocket client without a cookie leaves no session behind', async () => {
      // The 101 upgrade cannot carry Set-Cookie, so this session is reachable
      // only while the socket is: it is stamped and dropped on close.
      const countSessions = async () => (await vfs.children(ADMIN_ACCESS, SESSIONS_PATH)).length;

      const before = await countSessions();

      const client = await harness.createShellClient();
      assertEquals((await client.exec('pwd')).success, true);
      // Its own session must survive while the socket is open.
      assertEquals(await countSessions() > before, true);
      client.close();

      for (const end = Date.now() + PATIENCE_MS; Date.now() < end && await countSessions() > before;) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assertEquals(await countSessions(), before);
    });

    await t.step('a signed-in session survives the socket that used it', async () => {
      const { cookie: keepCookie, sessionPath: keepPath } = await harness.createHttpSession();

      // Same shape as above, but the session already existed and is signed in,
      // so it carries no boot stamp and must not be collected.
      const client = await ShellClient.connect(baseUrl, keepCookie);
      assertEquals((await client.exec('pwd')).success, true);
      client.close();

      await new Promise((r) => setTimeout(r, 200));
      assertEquals(await vfs.exists(ADMIN_ACCESS, keepPath), true);
    });

    await t.step('only a session node is a session, and what it holds is never the admin flag', async () => {
      const admin = await harness.createShellClient();
      await admin.exec('mkfile /tmp/admin-only.txt && echo "secret" > /tmp/admin-only.txt && chmod 0600 /tmp/admin-only.txt');
      admin.close();
      const fetchAs = async (cookieHeader: string) => {
        const res = await fetch(`${baseUrl}/file/tmp/admin-only.txt`, { headers: { cookie: cookieHeader } });
        await res.arrayBuffer();
        return res.status;
      };
      assertEquals(await fetchAs(cookie), 200);

      // A directory where a session would be, with a secret and the administrator's access.
      await vfs.create(ADMIN_ACCESS, NODE_TYPE_DIRECTORY, SESSIONS_PATH, 'session-forged', {
        attrs: { secret: 'known', access: { uid: 0, gid: 0, gids: [0] } },
      });
      assertEquals(await fetchAs('ein-test=forged.known') === 200, false);

      // A real session whose stored access carries the flag acts as its uid alone.
      await vfs.create<SessionAttrs>(ADMIN_ACCESS, NODE_TYPE_SESSION, SESSIONS_PATH, 'session-flagged', {
        props: { mode: 0o700 },
        attrs: {
          secret: 'known',
          access: { uid: 3000, gid: 3000, gids: [3000], admin: true },
          env: {},
          createdAt: Date.now(),
          lastActivity: Date.now(),
          expiresSec: 60 * 60,
        },
      });
      assertEquals(await fetchAs('ein-test=flagged.known') === 200, false);
    });

    await t.step('/__session answers whether the cookie signs in, and re-stamps a known one', async () => {
      const before = (await vfs.children(ADMIN_ACCESS, SESSIONS_PATH)).length;
      const ask = async (headers: Record<string, string>) => {
        const res = await fetch(`${baseUrl}/__session`, { headers });
        await res.arrayBuffer();
        assertEquals(res.headers.get('cache-control'), 'no-store');
        return res;
      };

      const signedIn = await ask({ cookie });
      assertEquals(signedIn.status, 204);
      const setCookie = signedIn.headers.get('set-cookie') ?? '';
      assertEquals(setCookie.includes(cookie.split('=')[1]), true, setCookie);
      assertEquals(setCookie.includes('Max-Age=86400') && setCookie.includes('Path=/'), true, setCookie);

      // The guest's own session is still its cookie, written again, and not a sign-in.
      const { cookie: guestCookie } = await harness.createHttpSession({ uid: GUEST_UID, gid: GUEST_GID, gids: [GUEST_GID] });
      const guest = await ask({ cookie: guestCookie });
      assertEquals(guest.status, 401);
      assertEquals((guest.headers.get('set-cookie') ?? '').includes(guestCookie.split('=')[1]), true);

      // No cookie, an ended session or a wrong secret: refused, and nothing minted in its place.
      const { cookie: endedCookie, sessionPath: endedPath } = await harness.createHttpSession();
      await vfs.update<SessionAttrs>(ADMIN_ACCESS, endedPath, { attrs: { expired: true } });
      const refused: Record<string, string>[] = [{}, { cookie: endedCookie }, { cookie: cookie.replace(/\.[^.]*$/, '.wrongsecret') }];
      for (const headers of refused) {
        const res = await ask(headers);
        assertEquals(res.status, 401, JSON.stringify(headers));
        assertEquals(res.headers.get('set-cookie'), null, JSON.stringify(headers));
      }
      assertEquals((await vfs.children(ADMIN_ACCESS, SESSIONS_PATH)).length, before + 2);
    });

    await t.step('signing in and signing out give the session a new secret, which only its own page takes up', async () => {
      // The cookie a guest's page got, as someone who planted it in a browser before its sign-in holds it.
      const res = await fetch(`${baseUrl}/`, { headers: NAVIGATION });
      await res.arrayBuffer();
      const planted = (res.headers.get('set-cookie') ?? '').split(';')[0];
      const sessionOf = (cookieHeader: string) => `${SESSIONS_PATH}/session-${cookieHeader.split('=')[1].split('.')[0]}`;
      const signsIn = async (cookieHeader: string) => {
        const answer = await fetch(`${baseUrl}/__session`, { headers: { cookie: cookieHeader } });
        await answer.arrayBuffer();
        return answer.status === 204;
      };
      const take = async (cookieHeader: string, handover: string) => {
        const answer = await fetch(`${baseUrl}/__session`, {
          method: 'POST',
          headers: { cookie: cookieHeader, 'content-type': 'application/json' },
          body: JSON.stringify({ handover }),
        });
        await answer.arrayBuffer();
        return { status: answer.status, cookie: (answer.headers.get('set-cookie') ?? '').split(';')[0] };
      };

      const page = await ShellClient.connect(baseUrl, planted);
      try {
        const { handover } = await page.execJson<{ handover?: string }>('login --session admin admin');
        assertEquals(typeof handover, 'string');
        assertEquals((await page.exec('cat /tmp/admin-only.txt')).success, true);
        assertEquals(await signsIn(planted), false, 'the planted cookie signs in nothing');
        const intruder = await ShellClient.connect(baseUrl, planted);
        // The administrator's file of an earlier step.
        assertEquals((await intruder.exec('cat /tmp/admin-only.txt')).success, false);
        intruder.close();
        await intruder.closed;

        assertEquals((await take(planted, 'A'.repeat(22))).status, 403);
        const taken = await take(planted, handover!);
        assertEquals(taken.status, 204);
        assertEquals(sessionOf(taken.cookie), sessionOf(planted));
        assertEquals(taken.cookie === planted, false);
        assertEquals(await signsIn(taken.cookie), true);
        assertEquals((await take(planted, handover!)).status, 403, 'a handover is taken once');

        // Signing out changes it again: whoever copied the signed-in cookie holds a guest's no longer.
        const out = await page.execJson<{ handover?: string }>('logout --session');
        const after = await take(taken.cookie, out.handover!);
        assertEquals(after.status, 204);
        assertEquals((await vfs.get<SessionAttrs>(ADMIN_ACCESS, sessionOf(planted))).attrs.secret, after.cookie.split('.')[1]);
        const stale = await ShellClient.connect(baseUrl, taken.cookie);
        assertEquals((await stale.exec('cat /tmp/admin-only.txt')).success, false);
        stale.close();
        await stale.closed;
      } finally {
        page.close();
        await page.closed;
      }
    });

    await t.step('a document loaded while a handover is pending loses neither that sign-in nor one made on it', async () => {
      const load = async (cookieHeader?: string) => {
        const answer = await fetch(`${baseUrl}/`, { headers: { ...NAVIGATION, ...(cookieHeader ? { cookie: cookieHeader } : {}) } });
        await answer.body?.cancel();
        return (answer.headers.get('set-cookie') ?? '').split(';')[0];
      };
      const take = async (cookieHeader: string, handover: string) => {
        const answer = await fetch(`${baseUrl}/__session`, {
          method: 'POST',
          headers: { cookie: cookieHeader, 'content-type': 'application/json' },
          body: JSON.stringify({ handover }),
        });
        await answer.body?.cancel();
        return { status: answer.status, name: nameOf((answer.headers.get('set-cookie') ?? '').split(';')[0]) };
      };
      const nameOf = (cookieHeader: string) => cookieHeader.split('=')[1]?.split('.')[0];
      const signIn = async (cookieHeader: string) => {
        const page = await ShellClient.connect(baseUrl, cookieHeader);
        const { handover } = await page.execJson<{ handover: string }>('login --session admin admin');
        page.close();
        await page.closed;
        return handover;
      };

      // Other tabs load: their guest's cookies each take the handover, whether a socket wrote the session or not.
      const old = await load();
      const token = await signIn(old);
      const [guest, second] = [await load(old), await load(old)];
      assertEquals(new Set([nameOf(old), nameOf(guest), nameOf(second)]).size, 3);
      const socket = await ShellClient.connect(baseUrl, guest);
      assertEquals((await take(guest, 'A'.repeat(22))).status, 403);
      assertEquals((await take(guest.replace(/\.[^.]*$/, `.${'0'.repeat(32)}`), token)).status, 403, 'a name alone takes nothing');
      assertEquals((await take(await load(), token)).status, 403, "a stranger's cookie takes nothing");
      assertEquals(await take(guest, token), { status: 204, name: nameOf(old) });
      socket.close();
      await socket.closed;

      // Answered after the handover was taken with another cookie: the token gets the browser the same cookie once more.
      assertEquals(await take(second, token), { status: 204, name: nameOf(old) });
      assertEquals((await take(second, 'A'.repeat(22))).status, 403);
      assertEquals((await take(old, token)).status, 403, "the session's old cookie takes nothing again");

      // Signed in on the page loaded meanwhile: that is the browser's sign-in from then on.
      const given = await load();
      const olderToken = await signIn(given);
      const later = await load(given);
      const laterToken = await signIn(later);
      assertEquals((await take(later, olderToken)).status, 403);
      assertEquals(await take(later, laterToken), { status: 204, name: nameOf(later) });

      // A share link opened on the page loaded meanwhile gives way to the sign-in.
      const before = await load();
      const linkToken = await signIn(before);
      const visitor = await load(before);
      const linkPage = await ShellClient.connect(baseUrl, visitor);
      const link = { id: 'l', uid: LINK_UID_BASE, path: '/tmp' };
      await vfs.update(ADMIN_ACCESS, `${SESSIONS_PATH}/session-${nameOf(visitor)}`, { attrs: { access: { uid: link.uid, gid: GUEST_GID, gids: [GUEST_GID], link } } });
      assertEquals(await take(visitor, linkToken), { status: 204, name: nameOf(before) });
      linkPage.close();
      await linkPage.closed;
    });

    await t.step('a document answered just after a handover was taken leaves the browser its new cookie', async () => {
      const load = async (cookieHeader?: string) => {
        const answer = await fetch(`${baseUrl}/`, { headers: { ...NAVIGATION, ...(cookieHeader ? { cookie: cookieHeader } : {}) } });
        await answer.body?.cancel();
        return answer.headers.get('set-cookie')?.split(';')[0];
      };
      const take = async (cookieHeader: string, handover: string) => {
        const answer = await fetch(`${baseUrl}/__session`, {
          method: 'POST',
          headers: { cookie: cookieHeader, 'content-type': 'application/json' },
          body: JSON.stringify({ handover }),
        });
        await answer.body?.cancel();
        return { status: answer.status, cookie: answer.headers.get('set-cookie')?.split(';')[0] };
      };
      const run = async (cookieHeader: string, command: string) => {
        const page = await ShellClient.connect(baseUrl, cookieHeader);
        const { handover } = await page.execJson<{ handover: string }>(command);
        page.close();
        await page.closed;
        return handover;
      };
      const later = async <T>(ms: number, act: () => Promise<T>): Promise<T> => {
        const now = Date.now;
        Date.now = () => now() + ms;
        try {
          return await act();
        } finally {
          Date.now = now;
        }
      };

      const old = (await load())!;
      const token = await run(old, 'login --session admin admin');
      const guest = (await load(old))!;

      // A take that fails leaves the old cookie's documents a guest's cookie, as before it
      const failing = vfs.update;
      vfs.update = (() => Promise.reject(new Error('connection terminated'))) as typeof failing;
      assertEquals((await take(old, token).finally(() => vfs.update = failing)).status, 500);
      assertEquals(typeof await load(old), 'string');

      // Asked for with the old cookie while the token is being taken out of the session, and after
      const sessionPath = `${SESSIONS_PATH}/session-${old.split('=')[1].split('.')[0]}`;
      const update = vfs.update;
      let meanwhile: string | undefined = 'not asked';
      vfs.update = (async (...args: Parameters<typeof update>) => {
        if (args[1] === sessionPath) {
          vfs.update = update;
          meanwhile = await load(old);
        }
        return await update.apply(vfs, args);
      }) as typeof update;
      const taken = await take(old, token).finally(() => vfs.update = update);
      assertEquals([taken.status, meanwhile, await load(old)], [204, undefined, undefined]);
      assertEquals(await load(guest), undefined, "nor does the guest's that replaced the old one come again");
      assertEquals(await load(taken.cookie), taken.cookie);
      assertEquals(await take(taken.cookie!, token), taken, 'the new cookie gets itself again');

      // Later the old cookie is any other that signs in nothing, and the token is spent
      await later(20_000, async () => {
        assertEquals((await take(guest, token)).status, 403);
        assertEquals(typeof await load(old), 'string');
      });

      // The next change to the sign-in ends what the token was still good for
      const next = await run(taken.cookie!, 'user-elevate --off --session');
      assertEquals((await take(guest, token)).status, 403);
      const noted = (await load(taken.cookie))!;
      assertEquals((await take(taken.cookie!, next)).status, 204);
      assertEquals((await take(noted, next)).status, 204);

      // A document whose session was read before the sign-in changed, and answered after the handover
      const fresh = (await load())!;
      const page = await ShellClient.connect(baseUrl, fresh);
      const freshPath = `${SESSIONS_PATH}/session-${fresh.split('=')[1].split('.')[0]}`;
      await vfs.update<SessionAttrs>(ADMIN_ACCESS, freshPath, { attrs: { lastActivity: 0 } });
      const write = vfs.update;
      let lost: { token: string; status: number } | undefined;
      vfs.update = (async (...args: Parameters<typeof write>) => {
        const written = await write.apply(vfs, args);
        if (args[1] === freshPath && !lost) {
          vfs.update = write;
          const { handover } = await page.execJson<{ handover: string }>('login --session admin admin');
          lost = { token: handover, status: (await take(fresh, handover)).status };
        }
        return written;
      }) as typeof write;
      assertEquals(await load(fresh).finally(() => vfs.update = write), undefined);
      assertEquals(lost?.status, 204);
      page.close();
      await page.closed;

      // A guest's cookie that came late is taken back by the page it loaded, whatever that page asked for first
      const start = (await load())!;
      const startToken = await run(start, 'login --session admin admin');
      const late = (await load(start))!;
      const signedIn = await take(start, startToken);
      assertEquals([signedIn.status, await load(late)], [204, undefined]);
      const latePage = await ShellClient.connect(baseUrl, late);
      assertEquals(await take(late, startToken), signedIn);
      latePage.close();
      await latePage.closed;

      // A sign-out whose answer was lost: asked again with the old cookie, the next document can be signed in on
      const signedInPage = await ShellClient.connect(baseUrl, signedIn.cookie);
      const signOut = (await signedInPage.execJson<{ handover: string }>('logout --session')).handover;
      assertEquals((await take(signedIn.cookie!, signOut)).status, 204);
      assertEquals(await load(signedIn.cookie), undefined);
      assertEquals((await take(signedIn.cookie!, signOut)).status, 403);
      const signedOut = (await load(signedIn.cookie))!;
      assertEquals((await take(signedOut, await run(signedOut, 'login --session admin admin'))).status, 204);
      signedInPage.close();
      await signedInPage.closed;

      // The new cookie never came: the token with the old one is refused, and the next document can be signed in on
      assertEquals((await take(fresh, 'A'.repeat(22))).status, 403);
      assertEquals(await load(fresh), undefined, 'any other token says nothing of it');
      assertEquals((await take(fresh, lost!.token)).status, 403);
      const again = (await load(fresh))!;
      assertEquals((await take(again, await run(again, 'login --session admin admin'))).status, 204);
    });

    await t.step('over HTTPS the cookie is the __Host- one, and the plain name is not read', async () => {
      const https = { 'x-forwarded-proto': 'https' };
      const res = await fetch(`${baseUrl}/`, { headers: { ...NAVIGATION, ...https } });
      await res.arrayBuffer();
      assertEquals((res.headers.get('set-cookie') ?? '').startsWith('__Host-ein-test='), true, res.headers.get('set-cookie') ?? '');

      const ask = async (headers: Record<string, string>) => {
        const answer = await fetch(`${baseUrl}/__session`, { headers });
        await answer.arrayBuffer();
        return answer.status;
      };
      assertEquals(await ask({ cookie, ...https }), 401);
      assertEquals(await ask({ cookie: `__Host-${cookie}`, ...https }), 204);
    });

    await t.step("the shell's socket behind a proxy that says wss reads the same __Host- cookie as the page", async () => {
      const socket = await ShellClient.connect(baseUrl, `__Host-${cookie}`, { 'x-forwarded-proto': 'wss' });
      try {
        const sid = String((await socket.exec('echo $SID')).data).trim();
        assertEquals(sid !== '' && sessionPath.endsWith(sid), true, `${sid} in ${sessionPath}`);
      } finally {
        socket.close();
        await socket.closed;
      }
    });

    await t.step('malformed cookie falls back to guest access', async () => {
      const res = await fetch(`${baseUrl}/file/tmp/probe.txt`, {
        headers: { cookie: 'ein-test=not-a-valid-value' },
      });
      // Answered as the guest, whom a closed archive refuses `/file`.
      assertEquals(res.status, 401);
      await res.arrayBuffer();
      assertEquals(res.headers.get('set-cookie'), null);
    });
  } finally {
    await harness.stop();
  }
});
