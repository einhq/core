/**
 * EiN as a server for Nextcloud's phone apps: finding it, signing in through the browser, the
 * account's files with the properties the apps read, the phone's upload folder in its own place,
 * large files in pieces, thumbnails by number, and an app password taken back.
 */

import { assert, assertEquals, assertMatch, assertNotEquals, assertStringIncludes } from '@std/assert';
import { encodeHex } from '@std/encoding';
import { join } from '@std/path';
import { ADMIN_ACCESS } from '../../../lib/access/mod.ts';
import { setAccountPassword } from '../../../lib/auth/account-password.ts';
import { listAppPasswords, newAppPassword } from '../../../lib/auth/app-password.ts';
import { AppSignIns, appSignIns, signInApp } from '../../../lib/auth/app-sign-ins.ts';
import { HOME_MODE, HOMES_PATH, RENDITIONS_PATH, USERS_PATH } from '../../../lib/paths.ts';
import { SystemTestHarness } from '../../../testing/mod.ts';
import type { NodeVFS } from '../../../vfs/mod.ts';
import type { UserAttrs } from '../../../vfs/types/user.ts';
import { fileByFileId, fileIdOf, idPrefixOf, ocIdOf } from '../nextcloud/file-id.ts';
import { isNextcloudPath } from '../nextcloud/handler.ts';
import { byFit } from '../nextcloud/preview.ts';
import { conditionEtag } from '../nextcloud/uploads.ts';

const fileRoot = Deno.makeTempDirSync({ prefix: 'ein-nextcloud-' });
const harness = new SystemTestHarness({ ssh: false, fileRoot });

// A 1x1 transparent PNG.
const PNG_BYTES = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
/** The start of an MP4 file, enough for its type to be read. */
const MP4_HEAD = Uint8Array.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x32]);

const ANDROID = 'Mozilla/5.0 (Android) Nextcloud-android/33.0.0';
const IPHONE = 'Mozilla/5.0 (iOS) Nextcloud-iOS/33.0.0';

const sha256Hex = async (data: Uint8Array) => encodeHex(new Uint8Array(await crypto.subtle.digest('SHA-256', data as Uint8Array<ArrayBuffer>)));
const basic = (login: string, password: string): string => `Basic ${btoa(`${login}:${password}`)}`;

/** An account with a home and a password, as `user-create` makes one. */
async function makeAccount(vfs: NodeVFS, username: string, uid: number, password: string, name = username): Promise<void> {
  await vfs.create<UserAttrs>(ADMIN_ACCESS, 'user', USERS_PATH, username, { props: { mode: 0o755 }, attrs: { name, uid, gid: uid } });
  await vfs.ensure(ADMIN_ACCESS, 'directory', HOMES_PATH, username, { props: { mode: HOME_MODE, uid, gid: uid } });
  await setAccountPassword(vfs, ADMIN_ACCESS, join(USERS_PATH, username), password, { CFG_PASSWORD_HASH_LOGN: '10' });
}

/** A PROPFIND for what the apps list a folder with, among it properties nobody keeps. */
const LISTING = `<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns"><d:prop>
  <d:getetag/><d:getcontentlength/><d:resourcetype/><oc:id/><oc:fileid/><oc:permissions/><oc:size/><nc:has-preview/><nc:note/></d:prop></d:propfind>`;

/** One listed resource's text, by the end of its href. */
const responseOf = (xml: string, href: string): string => {
  const found = xml.split('<d:response>').find((part) => part.startsWith(`<d:href>${href}</d:href>`));
  assert(found, `${href} is not listed in ${xml}`);
  return found;
};
const valueOf = (xml: string, name: string): string | undefined => new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1];

Deno.test("a node's number is a positive 64-bit integer that finds the start of its id again", () => {
  const id = '01KD3Z8Q4T7M2V5X9B1C6F0GHJ';
  const number = fileIdOf(id);
  assertMatch(number, /^\d{16,19}$/);
  assert(BigInt(number) < 2n ** 63n);
  assertEquals(idPrefixOf(number), id.slice(0, 14));
  assertNotEquals(fileIdOf('01KD3Z8Q4T7M2W5X9B1C6F0GHJ'), number);
  // As the app for iPhone takes the id apart: a number, `oc`, the instance.
  assertEquals(ocIdOf(id).split('oc'), [number, 'ein']);
  // A mounted folder's id is no ULID.
  assertMatch(fileIdOf('L3Vzci9tb2R1bGVz'), /^\d{1,19}$/);
  for (const no of ['', '0', '-1', '1x', '9223372036854775808', '99999999999999999999']) assertEquals(idPrefixOf(no), undefined);
});

Deno.test('the picture nearest to the size asked for is tried first, a cropped one only for a square', () => {
  const box = (width: number, fit: 'cover' | 'contain') => ({ width, height: width, fit, quality: 60, kinds: [] });
  const all = [box(320, 'cover'), box(512, 'contain'), box(800, 'contain'), box(1600, 'contain')];
  assertEquals(byFit(all, 256, true).map(({ width }) => width), [320, 512, 800, 1600]);
  assertEquals(byFit(all, 600, false).map(({ width }) => width), [800, 1600, 512]);
  assertEquals(byFit(all, 4000, false).map(({ width }) => width), [1600, 800, 512]);
});

Deno.test("the condition the app for iPhone puts on a file it replaces is that file's ETag", () => {
  assertEquals(conditionEtag('<https://ein.example/remote.php/dav/files/anna/a.mov> (["abc"])'), '"abc"');
  assertEquals(conditionEtag('(["abc"])'), '"abc"');
  assertEquals(conditionEtag('(<opaquelocktoken:1>)'), null);
});

Deno.test('a sign-in waits twenty minutes, is answered once and collected once', () => {
  let now = 1_000;
  const signIns = new AppSignIns(() => now);
  const grant = { username: 'anna', uid: 4101, label: 'Pixel 9' };
  const waiting = signIns.begin(ANDROID, '192.0.2.7')!;
  assertEquals(signIns.take(waiting.poll), undefined);
  assertEquals(signIns.take(waiting.token), undefined);
  assertEquals(signIns.allow(waiting.poll, grant), false);
  assertEquals(signIns.allow(waiting.token, grant), true);
  assertEquals(signIns.allow(waiting.token, { ...grant, username: 'bo' }), false);
  assertEquals(signIns.take(waiting.poll), grant);
  assertEquals(signIns.take(waiting.poll), undefined);

  const refused = signIns.begin(ANDROID, '192.0.2.7')!;
  signIns.refuse(refused.token);
  assertEquals(signIns.allow(refused.token, grant), false);

  const late = signIns.begin(ANDROID, '192.0.2.7')!;
  signIns.allow(late.token, grant);
  now += 20 * 60_000;
  assertEquals([signIns.find(late.token), signIns.take(late.poll)], [undefined, undefined]);

  // One address cannot fill it for the others.
  const many = Array.from({ length: 30 }, () => signIns.begin(ANDROID, '198.51.100.4'));
  assertEquals(many.filter(Boolean).length, 20);
  assert(signIns.begin(ANDROID, '192.0.2.7'));
});

Deno.test('the apps are told apart by what they call themselves, with the folder each uploads into', () => {
  assertEquals([signInApp(ANDROID).kind, signInApp(ANDROID).uploadNames[0]], ['android', 'InstantUpload']);
  assertEquals([signInApp(IPHONE).kind, signInApp(IPHONE).uploadNames[0]], ['ios', 'Photos']);
  assertEquals(signInApp('Mozilla/5.0 (Linux) mirall/3.15.0').kind, 'desktop');
  assertEquals(signInApp('curl/8').kind, 'other');
});

Deno.test("a Nextcloud server's addresses are told from EiN's own", () => {
  for (const path of ['/status.php', '/index.php/204', '/ocs/v2.php/cloud/user', '/remote.php/dav/files/anna/']) assertEquals(isNextcloudPath(path), true);
  for (const path of ['/', '/login', '/ocsx/', '/remote.phpx/', '/dav/home']) assertEquals(isNextcloudPath(path), false);
});

Deno.test({ name: "Nextcloud's phone apps", sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const { baseUrl, vfs } = await harness.start();
  const write = async (path: string, bytes: Uint8Array, attrs: Record<string, unknown> = {}) => {
    const slash = path.lastIndexOf('/');
    await vfs.ensure(ADMIN_ACCESS, 'file', path.slice(0, slash) || '/', path.slice(slash + 1));
    const handle = await vfs.open(ADMIN_ACCESS, path, { mode: 'w' });
    await handle.write(bytes);
    await handle.close();
    await vfs.update(ADMIN_ACCESS, path, { attrs });
  };
  // The harness starts without the seeded files; an install has them.
  await write('/etc/frozen-uploads', await Deno.readFile(new URL('../../../builtin/core/etc/frozen-uploads', import.meta.url)));
  await makeAccount(vfs, 'anna', 4101, 'sailboat', 'Anna Andersson');
  await makeAccount(vfs, 'cecilia', 4102, 'lingon');
  const owned = { props: { uid: 4101, gid: 4101, mode: 0o700 } };
  await vfs.ensure(ADMIN_ACCESS, 'directory', '/home/anna', 'staging', owned);
  await vfs.ensure(ADMIN_ACCESS, 'directory', '/home/anna/staging', 'pixel', owned);
  await vfs.ensure(ADMIN_ACCESS, 'directory', '/home/anna', 'letters', owned);

  const uploads = { path: '/home/anna/staging/pixel', label: 'Pixel 9', names: signInApp(ANDROID).uploadNames };
  let auth = '';
  const request = async (method: string, path: string, init: { headers?: Record<string, string>; body?: BodyInit } = {}) => {
    const res = await fetch(`${baseUrl}${path}`, { method, headers: { ...(auth ? { authorization: auth } : {}), 'user-agent': ANDROID, ...init.headers }, body: init.body });
    return { status: res.status, headers: res.headers, text: await res.text() };
  };
  const list = async (path: string, depth = '1') => (await request('PROPFIND', path, { headers: { depth }, body: LISTING })).text;
  const files = '/remote.php/dav/files/anna';

  try {
    await t.step('the server is found, and says what it can do before anyone signs in', async () => {
      const status = JSON.parse((await request('GET', '/status.php')).text);
      assertEquals([status.installed, status.productname, status.maintenance], [true, 'EiN', false]);
      assertEquals((await request('GET', '/index.php/204')).status, 204);
      for (const [version, code] of [['v1', 100], ['v2', 200]] as const) {
        const { ocs } = JSON.parse((await request('GET', `/ocs/${version}.php/cloud/capabilities?format=json`)).text);
        assertEquals([ocs.meta.status, ocs.meta.statuscode], ['ok', code]);
        assertEquals([ocs.data.version.major, ocs.data.capabilities.files.bigfilechunking, ocs.data.capabilities.files_sharing.api_enabled], [31, true, false]);
      }
    });

    await t.step('everything else asks for a sign-in, and a page of another origin is refused', async () => {
      for (
        const [method, path] of [['GET', '/ocs/v2.php/cloud/user'], ['PROPFIND', `${files}/`], ['GET', '/index.php/core/preview?fileId=1'], ['GET', '/index.php/apps/notes']]
      ) {
        const answer = await request(method, path);
        assertEquals([path, answer.status], [path, 401]);
        assertStringIncludes(answer.headers.get('www-authenticate') ?? '', 'Basic');
      }
      assertEquals((await request('POST', '/index.php/login/v2', { headers: { origin: 'http://other.example' } })).status, 403);
    });

    await t.step('the app is let in through the browser and gets a password of its own, once', async () => {
      const begun = await request('POST', '/index.php/login/v2', { headers: { 'x-forwarded-proto': 'https', host: 'ein.wrenfield.example' } });
      const { poll, login } = JSON.parse(begun.text);
      const origin = new URL(login).origin;
      assertMatch(login, /^https:\/\/[^/]+\/connect\/[A-Za-z0-9]{22}$/);
      assertEquals(poll.endpoint, `${origin}/index.php/login/v2/poll`);

      const ask = (body = `token=${poll.token}`) =>
        request('POST', '/index.php/login/v2/poll', { headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-proto': 'https' }, body });
      assertEquals((await ask()).status, 404);
      const token = login.slice(login.lastIndexOf('/') + 1);
      assertEquals(appSignIns.find(token)?.agent, ANDROID);
      assertEquals((await ask(`token=${token}`)).status, 404);
      appSignIns.allow(token, { username: 'anna', uid: 4101, label: 'Pixel 9', uploads });

      const granted = JSON.parse((await ask()).text);
      assertEquals([granted.server, granted.loginName], [origin, 'anna']);
      assertEquals((await ask()).status, 404);
      auth = basic('anna', granted.appPassword);

      const [kept] = await listAppPasswords(vfs, '/etc/users/anna');
      assertEquals([kept.attrs.label, kept.attrs.uploads?.path], ['Pixel 9', uploads.path]);
      assertEquals(JSON.stringify(kept).includes(granted.appPassword.split('.')[1]), false);
      assertEquals((await vfs.get(ADMIN_ACCESS, `/etc/users/anna/.apps/${kept.id}`)).props.mode & 0o077, 0);
    });

    await t.step('the app for iPhone asks with the token in the address', async () => {
      const { poll, login } = JSON.parse((await request('POST', '/index.php/login/v2', { headers: { 'user-agent': IPHONE } })).text);
      appSignIns.allow(login.slice(login.lastIndexOf('/') + 1), { username: 'anna', uid: 4101, label: 'iPhone' });
      assertEquals((await request('POST', `/index.php/login/v2/poll?token=${poll.token}`)).status, 200);
    });

    await t.step('it is told whose account it has', async () => {
      const { ocs } = JSON.parse((await request('GET', '/ocs/v2.php/cloud/user?format=json')).text);
      assertEquals([ocs.data.id, ocs.data.displayname, ocs.data.quota.quota], ['anna', 'Anna Andersson', -3]);
      assertEquals((await request('GET', '/ocs/v2.php/cloud/users/anna?format=json')).status, 200);
      assertEquals((await request('GET', '/ocs/v2.php/cloud/users/cecilia?format=json')).status, 404);
      const absent = await request('GET', '/ocs/v2.php/apps/notifications/api/v2/notifications?format=json');
      assertEquals([absent.status, JSON.parse(absent.text).ocs.meta.status], [404, 'failure']);
      assertEquals((await vfs.accessLog(ADMIN_ACCESS, { uid: 4101, events: ['sign-in'], limit: 10 })).map(({ via, method }) => [via, method]), [['dav', 'token']]);
    });

    await t.step("its files are the account's home, with the phone's upload folder at the top under the app's name for it", async () => {
      const xml = await list(`${files}/`);
      const home = responseOf(xml, `${files}/`);
      assertEquals(valueOf(home, 'oc:permissions'), 'GCK');
      const folder = responseOf(xml, `${files}/InstantUpload/`);
      assertEquals(valueOf(folder, 'oc:permissions'), 'GCK');
      assertStringIncludes(folder, '<d:resourcetype><d:collection/></d:resourcetype>');
      assertStringIncludes(folder, '<nc:note/></d:prop><d:status>HTTP/1.1 404 Not Found');
      const letters = responseOf(xml, `${files}/letters/`);
      assertEquals(valueOf(letters, 'oc:permissions'), 'GDNVCK');
      assertMatch(valueOf(letters, 'oc:fileid')!, /^\d{16,19}$/);
      assertEquals(valueOf(letters, 'oc:id'), `${valueOf(letters, 'oc:fileid')}ocein`);
      // A folder's ETag is new with each answer, so the apps look inside again.
      assertNotEquals(valueOf(letters, 'd:getetag'), valueOf(responseOf(await list(`${files}/`), `${files}/letters/`), 'd:getetag'));
      assertEquals((await list(`${files}/`, '0')).match(/<d:response>/g)?.length, 1);
      assertStringIncludes(await list('/remote.php/webdav/'), '<d:href>/remote.php/webdav/letters/</d:href>');
    });

    const sha = await sha256Hex(PNG_BYTES);

    await t.step("a photo lands in the phone's staging category, with its time, and is frozen", async () => {
      assertEquals((await request('MKCOL', `${files}/InstantUpload/Camera`)).status, 201);
      const put = await request('PUT', `${files}/InstantUpload/Camera/PXL_0001.png`, { headers: { 'x-oc-mtime': '1600000000' }, body: PNG_BYTES });
      assertEquals([put.status, put.headers.get('oc-etag')], [201, `"${sha}"`]);
      const node = await vfs.get(ADMIN_ACCESS, '/home/anna/staging/pixel/Camera/PXL_0001.png');
      assertEquals(put.headers.get('oc-fileid'), ocIdOf(node.id));
      assertEquals([node.props.uid, node.attrs.mimetype, node.attrs.frozen, node.attrs.writtenAt], [4101, 'image/png', true, '2020-09-13T12:26:40.000Z']);

      const listed = responseOf(await list(`${files}/AutoUpload/Camera/`), `${files}/AutoUpload/Camera/PXL_0001.png`);
      assertEquals([valueOf(listed, 'oc:permissions'), valueOf(listed, 'nc:has-preview'), valueOf(listed, 'oc:size')], ['GDNV', 'true', String(PNG_BYTES.length)]);
      assertEquals(await vfs.exists(ADMIN_ACCESS, '/home/anna/InstantUpload'), false);
    });

    await t.step('the same photo sent again is there already, and another over it is refused', async () => {
      assertEquals((await request('PUT', `${files}/InstantUpload/Camera/PXL_0001.png`, { body: PNG_BYTES })).status, 204);
      const other = PNG_BYTES.slice();
      other[other.length - 1] ^= 1;
      assertEquals((await request('PUT', `${files}/InstantUpload/Camera/PXL_0001.png`, { body: other })).status, 403);
      assertEquals((await vfs.get(ADMIN_ACCESS, '/home/anna/staging/pixel/Camera/PXL_0001.png')).attrs.sha256, sha);
    });

    await t.step('missing folders are made when the app asks for it, and only then', async () => {
      const path = `${files}/InstantUpload/2026/12/IMG_0002.txt`;
      assertEquals((await request('PUT', path, { body: 'x' })).status, 409);
      assertEquals((await request('PUT', path, { headers: { 'x-nc-webdav-auto-mkcol': '1' }, body: 'x' })).status, 201);
      assertEquals((await vfs.get(ADMIN_ACCESS, '/home/anna/staging/pixel/2026/12')).props.uid, 4101);
    });

    await t.step('the home and the upload folder are not moved, deleted or written over', async () => {
      const into = (name: string) => ({ headers: { destination: `${baseUrl}${files}/${name}` } });
      assertEquals((await request('DELETE', `${files}/`)).status, 403);
      assertEquals((await request('DELETE', `${files}/InstantUpload`)).status, 403);
      assertEquals((await request('MOVE', `${files}/InstantUpload`, into('elsewhere'))).status, 403);
      assertEquals((await request('MOVE', `${files}/letters`, into('AutoUpload'))).status, 403);
      assertEquals((await request('MKCOL', `${files}/InstantUpload`)).status, 405);
      assertEquals((await request('MOVE', `${files}/letters`, into('post'))).status, 201);
      assertEquals((await request('MOVE', `${files}/post`, into('letters'))).status, 201);
      assertEquals((await request('PROPFIND', '/remote.php/dav/files/cecilia/', { body: LISTING })).status, 404);
      assertEquals((await request('SEARCH', '/remote.php/dav/')).status, 404);
      assertEquals((await request('GET', '/index.php/apps/notes')).status, 404);
    });

    const pieces = '/remote.php/dav/uploads/anna/0cc175b9c0f1b6a831c399e269772661';
    const spool = '/var/spool/uploads/4101';
    const video = new Uint8Array(3000);
    video.set(MP4_HEAD);
    video.fill(7, 1000, 2000);
    video.fill(9, 2000);
    const piece = (number: string, bytes: Uint8Array) => request('PUT', `${pieces}/${number}`, { headers: { 'oc-total-length': String(video.length) }, body: bytes.slice() });
    const assembled = (name: string, headers: Record<string, string> = {}) =>
      request('MOVE', `${pieces}/.file`, { headers: { destination: `${baseUrl}${files}/${name}`, 'x-oc-mtime': '1600000000', ...headers } });

    await t.step('a large video comes in pieces, goes on after a break, and is one file', async () => {
      assertEquals((await request('PROPFIND', `${pieces}/`, { headers: { depth: '0' }, body: LISTING })).status, 404);
      assertEquals((await request('MKCOL', pieces)).status, 201);
      assertEquals((await request('MKCOL', pieces)).status, 405);
      assertEquals((await piece('000001', video.subarray(0, 1000))).status, 201);
      assertEquals((await piece('000002', video.subarray(1000, 2000))).status, 201);
      // What the app counts on from: each piece by its number, with its length.
      const waiting = await list(`${pieces}/`);
      assertEquals(valueOf(responseOf(waiting, `${pieces}/000002`), 'd:getcontentlength'), '1000');
      assertEquals(waiting.match(/<d:response>/g)?.length, 3);
      assertEquals((await piece('000003', video.subarray(2000))).status, 201);

      const done = await assembled('InstantUpload/VID_0001.mp4');
      assertEquals([done.status, done.headers.get('oc-etag')], [201, `"${await sha256Hex(video)}"`]);
      const node = await vfs.get(ADMIN_ACCESS, '/home/anna/staging/pixel/VID_0001.mp4');
      assertEquals([node.attrs.size, node.attrs.mimetype, node.attrs.writtenAt, node.props.uid], [3000, 'video/mp4', '2020-09-13T12:26:40.000Z', 4101]);
      assertEquals(done.headers.get('oc-fileid'), ocIdOf(node.id));
      assertEquals((await vfs.children(ADMIN_ACCESS, spool)).length, 0);
    });

    await t.step('pieces that are not the whole file are let go, so the app starts over', async () => {
      await request('MKCOL', pieces);
      await piece('000001', video.subarray(0, 1000));
      assertEquals((await assembled('InstantUpload/VID_0002.mp4')).status, 409);
      assertEquals(await vfs.exists(ADMIN_ACCESS, '/home/anna/staging/pixel/VID_0002.mp4'), false);
      assertEquals((await request('PROPFIND', `${pieces}/`, { body: LISTING })).status, 404);
    });

    await t.step('a piece that a power cut shortened is not put into a file', async () => {
      await request('MKCOL', pieces);
      await piece('000001', video.subarray(0, 2000));
      await piece('000002', video.subarray(2000));
      const [folder] = await vfs.children(ADMIN_ACCESS, spool);
      const { id } = await vfs.get(ADMIN_ACCESS, `${spool}/${folder.name}/000002`);
      await Deno.truncate(`${fileRoot}/${id.slice(-2)}/${id}`, 10);
      assertEquals((await assembled('InstantUpload/VID_0003.mp4')).status, 409);
      assertEquals(await vfs.exists(ADMIN_ACCESS, '/home/anna/staging/pixel/VID_0003.mp4'), false);
      assertEquals((await vfs.children(ADMIN_ACCESS, spool)).length, 0);
    });

    await t.step('pieces replace a file only when it is still the one the app knows', async () => {
      await write('/home/anna/letters/plan.txt', new TextEncoder().encode('one'));
      await vfs.update(ADMIN_ACCESS, '/home/anna/letters/plan.txt', { props: { uid: 4101, gid: 4101 } });
      const etag = `"${await sha256Hex(new TextEncoder().encode('one'))}"`;
      for (const [condition, status] of [['(["stale"])', 412], [`(<urn:lock>)`, 412], [`(["${etag.slice(1, -1)}"])`, 204]] as const) {
        await request('MKCOL', pieces);
        await request('PUT', `${pieces}/1`, { body: 'two' });
        assertEquals([condition, (await assembled('letters/plan.txt', { if: `<${baseUrl}${files}/letters/plan.txt> ${condition}` })).status], [condition, status]);
      }
      assertEquals((await request('GET', `${files}/letters/plan.txt`)).text, 'two');
    });

    await t.step("an upload's pieces count toward the room the account has, and are its alone", async () => {
      await write('/etc/config', new TextEncoder().encode(`export CFG_UPLOAD_SPOOL_GB='0.000002'\n`));
      try {
        await request('MKCOL', pieces);
        const unsaid = (number: string) => request('PUT', `${pieces}/${number}`, { body: video.slice(0, 1500) });
        assertEquals((await unsaid('000001')).status, 201);
        assertEquals((await unsaid('000002')).status, 507);
        // The same piece again takes the place of the first.
        assertEquals((await unsaid('000001')).status, 204);
        // A file that can never fit is refused at its first piece.
        assertEquals((await piece('000002', video.subarray(0, 10))).status, 507);
        assertEquals((await request('PUT', `${pieces}/one`, { body: 'x' })).status, 400);
        assertEquals((await request('DELETE', pieces)).status, 204);
        assertEquals((await vfs.children(ADMIN_ACCESS, spool)).length, 0);
      } finally {
        await vfs.unlink(ADMIN_ACCESS, '/etc/config', '/etc');
      }
      assertEquals((await request('MKCOL', '/remote.php/dav/uploads/anna/..%2F0')).status, 400);
      assertEquals((await request('MKCOL', '/remote.php/dav/uploads/cecilia/1')).status, 404);
    });

    await t.step("a file's picture is found by its number, for whoever may read the file", async () => {
      const path = '/home/anna/staging/pixel/Camera/PXL_0001.png';
      const node = await vfs.get(ADMIN_ACCESS, path);
      const preview = (query: string) => request('GET', `/index.php/core/preview?fileId=${fileIdOf(node.id)}${query}`);
      assertEquals((await preview('&x=256&y=256')).status, 404);

      await write(
        RENDITIONS_PATH,
        new TextEncoder().encode('image:\n  thumb: { width: 320, height: 320, fit: cover, quality: 55 }\n  small: { width: 800, height: 800, fit: contain, quality: 60 }\n'),
      );
      await vfs.ensure(ADMIN_ACCESS, 'directory', path, 'thumbnails');
      for (const name of ['320x320.avif', '800x800.avif']) {
        await write(`${path}/thumbnails/${name}`, new TextEncoder().encode(name), { mimetype: 'image/avif', sourceId: node.id });
      }
      assertEquals((await preview('&x=256&y=256&a=1')).text, '800x800.avif');
      assertEquals((await preview('&x=256&y=256&a=0')).text, '320x320.avif');
      assertEquals((await preview('&x=4000&y=4000')).text, '800x800.avif');
      assertEquals(await fileByFileId(vfs, { uid: 4102, gid: 4102, gids: [4102] }, fileIdOf(node.id)), undefined);
      assertEquals((await request('GET', '/index.php/core/preview?fileId=12')).status, 404);
    });

    await t.step('without its upload folder the app makes one of its own in the home, and nothing is lost', async () => {
      const { password } = await newAppPassword(vfs, '/etc/users/anna', 'Old phone', { ...uploads, path: '/home/anna/staging/gone' });
      const old = { headers: { authorization: basic('anna', password) } };
      assertEquals((await request('MKCOL', `${files}/InstantUpload`, old)).status, 201);
      assertEquals((await request('PUT', `${files}/InstantUpload/a.png`, { ...old, body: PNG_BYTES })).status, 201);
      assertEquals(await vfs.exists(ADMIN_ACCESS, '/home/anna/InstantUpload/a.png'), true);
      // The other phone's folder of that name is still its own.
      assertEquals((await list(`${files}/InstantUpload/`)).includes('a.png'), false);
    });

    await t.step('an app password signs in at /dav too, only as its own account', async () => {
      const at = (login: string) => request('PROPFIND', '/dav/home/anna/', { headers: { authorization: basic(login, atob(auth.slice(6)).split(':')[1]) }, body: LISTING });
      assertEquals((await at('anna')).status, 207);
      assertEquals((await at('cecilia')).status, 401);
    });

    await t.step('removing the account in the app takes its password back, and refusals hold nobody else back', async () => {
      assertEquals((await request('DELETE', '/ocs/v2.php/core/apppassword')).status, 200);
      for (let i = 0; i < 12; i++) assertEquals((await request('PROPFIND', `${files}/`, { body: LISTING })).status, 401);
      assertEquals((await listAppPasswords(vfs, '/etc/users/anna')).map(({ attrs }) => attrs.label).includes('Pixel 9'), false);
      auth = basic('anna', 'sailboat');
      assertEquals((await request('PROPFIND', `${files}/`, { body: LISTING })).status, 207);
      // The account's own password has no app password to take back.
      assertEquals((await request('DELETE', '/ocs/v2.php/core/apppassword')).status, 403);
    });

    await t.step("a disabled account's app passwords stop at the next request", async () => {
      const { password } = await newAppPassword(vfs, '/etc/users/anna', 'Tablet');
      auth = basic('anna', password);
      assertEquals((await request('GET', '/ocs/v2.php/cloud/user')).status, 200);
      await vfs.update<UserAttrs>(ADMIN_ACCESS, '/etc/users/anna', { attrs: { inactive: true } });
      assertEquals((await request('GET', '/ocs/v2.php/cloud/user')).status, 401);
    });
  } finally {
    await harness.stop();
    await Deno.remove(fileRoot, { recursive: true });
  }
});
