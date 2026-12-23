/**
 * What Nextcloud's apps ask of a server besides its files, `/ocs/v1.php/` and `/ocs/v2.php/`: what
 * it can do, whose account they have, and to forget their password when the account is removed from
 * the app. Everything else they try, such as notifications, shares and the dashboard, is answered
 * as not there, which the apps take as a server without it.
 */

import { join } from '@std/path';
import { removeAppPassword } from '../../../lib/auth/app-password.ts';
import { accountNamed } from '../../../lib/auth/display-account.ts';
import { USERS_PATH } from '../../../lib/paths.ts';
import type { DavUser } from '../dav/sign-in.ts';
import type { HttpServerConfig } from '../types.ts';
import { reachedAt } from './login.ts';

/**
 * The Nextcloud whose ways are spoken. The apps leave out or change what they do by it: 31 is new
 * enough for none of them to warn, and older than the version from which Android's app expects the
 * server to make missing folders and to ask about names Windows does not take.
 */
const VERSION = { major: 31, minor: 0, micro: 0, string: '31.0.0' };

const PRODUCT = 'EiN';

/** EiN's own blue, as the apps colour their bars with it. */
const COLOUR = '#2b70d6';

/** The largest piece the apps are asked to send: what a weak connection can lose of a video. */
const MAX_PIECE_BYTES = 40 * 1024 * 1024;

/** `status.php`: whether there is a server, and which. */
export const statusAnswer = (): Response =>
  Response.json({
    installed: true,
    maintenance: false,
    needsDbUpgrade: false,
    version: `${VERSION.string}.0`,
    versionstring: VERSION.string,
    edition: '',
    productname: PRODUCT,
    extendedSupport: false,
  }, { headers: { 'Cache-Control': 'no-store' } });

/** An answer in OCS's envelope, whose `v1.php` says a success as 100 and `v2.php` as 200. */
function ocs(url: URL, status: number, message: string, data: unknown = []): Response {
  const ok = status < 400;
  const statuscode = ok && url.pathname.startsWith('/ocs/v1.php/') ? 100 : status;
  return Response.json({ ocs: { meta: { status: ok ? 'ok' : 'failure', statuscode, message }, data } }, { status, headers: { 'Cache-Control': 'no-store' } });
}

const capabilities = (origin: string) => ({
  version: { ...VERSION, edition: '', extendedSupport: false },
  capabilities: {
    core: { pollinterval: 60, 'webdav-root': 'remote.php/webdav' },
    dav: { chunking: '1.0' },
    files: {
      bigfilechunking: true,
      chunked_upload: { max_size: MAX_PIECE_BYTES, max_parallel_count: 1 },
      undelete: false,
      versioning: false,
      comments: false,
      forbidden_filenames: [],
      forbidden_filename_basenames: [],
      forbidden_filename_characters: [],
      forbidden_filename_extensions: [],
    },
    files_sharing: { api_enabled: false, resharing: false, public: { enabled: false } },
    theming: {
      name: PRODUCT,
      url: origin,
      slogan: '',
      color: COLOUR,
      'color-text': '#ffffff',
      'color-element': COLOUR,
      'color-element-bright': COLOUR,
      'color-element-dark': COLOUR,
      logo: `${origin}/android-chrome-192x192.png`,
      background: COLOUR,
      'background-plain': true,
      'background-default': true,
      logoheader: `${origin}/android-chrome-192x192.png`,
      favicon: `${origin}/favicon.svg`,
    },
  },
});

/** Whether anyone may ask for `path`: what the server can do, which the apps look up before anyone signs in. */
export const isOpenOcs = (path: string): boolean => path === '/cloud/capabilities';

/** Answer `path`, what follows `/ocs/v<n>.php`, for `user`; without one, only what `isOpenOcs` says. */
export async function handleOcs(config: HttpServerConfig, req: Request, url: URL, path: string, user: DavUser | undefined): Promise<Response> {
  await req.body?.cancel().catch(() => {});
  const read = req.method === 'GET';
  if (read && isOpenOcs(path)) return ocs(url, 200, 'OK', capabilities(reachedAt(req, url)));
  if (!user) return ocs(url, 401, 'Current user is not logged in');

  if (read && (path === '/cloud/user' || path === `/cloud/users/${encodeURIComponent(user.username)}`)) {
    const account = await accountNamed(config.vfs, user.username);
    const name = account?.node.attrs.name || user.username;
    return ocs(url, 200, 'OK', {
      id: user.username,
      enabled: true,
      displayname: name,
      'display-name': name,
      email: account?.node.attrs.email ?? null,
      groups: [],
      language: 'en',
      locale: '',
      // Nextcloud's word for an account without a limit.
      quota: { free: -3, used: 0, total: -3, relative: 0, quota: -3 },
    });
  }
  if (req.method === 'DELETE' && path === '/core/apppassword') {
    if (!user.app) return ocs(url, 403, 'not signed in with an app password');
    await removeAppPassword(config.vfs, join(USERS_PATH, user.username), user.app.id);
    return ocs(url, 200, 'OK');
  }
  return ocs(url, 404, 'not found');
}
