/**
 * EiN as a server for Nextcloud's phone apps, which back a phone's photos up by themselves and
 * need nothing set up beyond EiN's address and a sign-in. They are served what they ask for at the
 * addresses Nextcloud has:
 *
 *   /status.php                                 that there is a server
 *   /index.php/login/v2, …/poll                 the sign-in through the browser (`login.ts`)
 *   /index.php/204                              an empty answer: that the network reaches EiN
 *   /ocs/v1.php/…, /ocs/v2.php/…                what the server can do, whose account it is (`ocs.ts`)
 *   /remote.php/dav/files/<user>/, …/webdav/    the account's files over WebDAV (`files.ts`)
 *   /remote.php/dav/uploads/<user>/<id>/        large files in pieces (`uploads.ts`)
 *   /index.php/core/preview                     a file's picture (`preview.ts`)
 *
 * All but the first three, and what the server can do, need HTTP Basic, with an app password or
 * the account's own, as `/dav` does; the session cookie means nothing here. What the apps ask for
 * beyond this is answered 404, which they take as a server without it.
 */

import { clientAddress } from '../client-address.ts';
import { davAnswer, type DavContext, davOptions, serveDav } from '../dav/handler.ts';
import { isUnder, pathUnder } from '../dav/paths.ts';
import { refuse } from '../dav/write.ts';
import { isCrossOrigin } from '../same-origin.ts';
import { filesMount, makeParents } from './files.ts';
import { beginLogin, pollLogin } from './login.ts';
import { handleOcs, isOpenOcs, statusAnswer } from './ocs.ts';
import { handlePreview } from './preview.ts';
import { handleUploads } from './uploads.ts';

const TOPS = ['/index.php', '/ocs', '/remote.php'];

/** Whether a URL path is one of a Nextcloud server's. */
export const isNextcloudPath = (pathname: string): boolean => pathname === '/status.php' || TOPS.some((top) => pathname.startsWith(`${top}/`));

const OCS_PATH = /^\/ocs\/v[12]\.php(\/.*)$/;

/** An account's files or uploads: the area, the account as the app wrote it, and what follows. */
const DAV_AREA = /^\/remote\.php\/dav\/(files|uploads)\/([^/]+)(\/.*)?$/;

const WEBDAV = '/remote.php/webdav';

/** Whether `segment` of a URL names the account `username`. */
function namesAccount(segment: string, username: string): boolean {
  try {
    return decodeURIComponent(segment).toLowerCase() === username;
  } catch {
    return false;
  }
}

/** Answer a request at one of a Nextcloud server's addresses (`isNextcloudPath`). */
export async function handleNextcloud(ctx: DavContext, req: Request, url: URL, remoteAddr: Deno.Addr): Promise<Response> {
  if (isCrossOrigin(req.headers)) return await refuse(req, 403, "a page of another origin may not use Nextcloud's addresses");
  const { pathname } = url;
  const from = clientAddress(req.headers, remoteAddr);
  const post = req.method === 'POST';

  if (pathname === '/status.php') return statusAnswer();
  if (pathname === '/index.php/204') return new Response(null, { status: 204 });
  if (post && pathname === '/index.php/login/v2') return await beginLogin(req, url, from);
  if (post && pathname === '/index.php/login/v2/poll') return await pollLogin(ctx, req, url);
  if (req.method === 'OPTIONS') return await davOptions(req);

  const ocsPath = OCS_PATH.exec(pathname)?.[1];
  if (ocsPath !== undefined && isOpenOcs(ocsPath) && !req.headers.has('authorization')) return await handleOcs(ctx, req, url, ocsPath, undefined);

  const user = await ctx.signIns.signIn(req.headers, from);
  if (user instanceof Response) {
    await req.body?.cancel().catch(() => {});
    return user;
  }

  if (ocsPath !== undefined) return await handleOcs(ctx, req, url, ocsPath, user);
  if (pathname === '/index.php/core/preview') return await davAnswer(req, () => handlePreview(ctx, req, url, user));

  const [, area, account] = DAV_AREA.exec(pathname) ?? [];
  if (area !== undefined && !namesAccount(account, user.username)) return await refuse(req, 404, 'not found');
  const prefix = area !== undefined ? `/remote.php/dav/${area}/${account}` : WEBDAV;
  if (!isUnder(prefix, pathname)) return await refuse(req, 404, 'not found');
  const path = pathUnder(prefix, pathname);
  if (path === undefined) return await refuse(req, 400, 'not a path in the tree');

  return await davAnswer(req, async () => {
    const mount = await filesMount(ctx.vfs, user, area === 'uploads' ? `/remote.php/dav/files/${account}` : prefix);
    if (area === 'uploads') return await handleUploads(ctx, req, url, user, prefix, path, mount);
    if (req.method === 'PUT' && req.headers.get('x-nc-webdav-auto-mkcol')?.trim() === '1') await makeParents(ctx.vfs, user, mount, path);
    return await serveDav(ctx, req, url, { mount, user, from }, path);
  });
}
