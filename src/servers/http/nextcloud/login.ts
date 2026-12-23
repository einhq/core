/**
 * How Nextcloud's apps sign in ("Login Flow v2"): the app asks for a sign-in, opens the page it is
 * given in the phone's browser, and asks again and again whether it was let in. The page is EiN's
 * own, `/connect/<token>`, where whoever is signed in lets the app in (`app-sign-in`); the app is
 * then given an app password made for it (`app-password`), once.
 */

import { accountNamed } from '../../../lib/auth/display-account.ts';
import { newAppPassword } from '../../../lib/auth/app-password.ts';
import { appSignIns } from '../../../lib/auth/app-sign-ins.ts';
import { USERS_PATH } from '../../../lib/paths.ts';
import { createLogger } from '../../../managers/logger/mod.ts';
import { loginRefusal } from '../../../vfs/types/user.ts';
import { BodyTooLargeError, readBody, tooLarge } from '../body-limit.ts';
import { isForwardedHttps } from '../session.ts';
import type { HttpServerConfig } from '../types.ts';

const logger = createLogger('nextcloud');

/** The most a request to be let in, or to ask about one, sends. */
const BODY_LIMIT = 4096;

const NO_STORE = { 'Cache-Control': 'no-store' };

/** What is kept of an app's `User-Agent`. */
const MAX_AGENT = 300;

const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), { status, headers: { ...NO_STORE, 'Content-Type': 'application/json; charset=utf-8' } });

/** The address the app reached EiN at, as it goes on using it: the host it asked for, over HTTPS when a proxy says so. */
export const reachedAt = (req: Request, url: URL): string => `${isForwardedHttps(req.headers) ? 'https' : 'http'}://${req.headers.get('host') ?? url.host}`;

/** `POST /index.php/login/v2`: a sign-in to answer, for anyone. */
export async function beginLogin(req: Request, url: URL, from: string | undefined): Promise<Response> {
  await req.body?.cancel().catch(() => {});
  const waiting = appSignIns.begin((req.headers.get('user-agent') ?? '').slice(0, MAX_AGENT), from);
  if (!waiting) return json({}, 429);
  const server = reachedAt(req, url);
  return json({ poll: { token: waiting.poll, endpoint: `${server}/index.php/login/v2/poll` }, login: `${server}/connect/${waiting.token}` });
}

/**
 * `POST /index.php/login/v2/poll`, its `token` in the body or, from the app for iPhone, the
 * address: 404 until the person has answered, which is what the apps take as "not yet".
 */
export async function pollLogin(config: HttpServerConfig, req: Request, url: URL): Promise<Response> {
  let token = url.searchParams.get('token');
  try {
    const body = new TextDecoder().decode(await readBody(req, BODY_LIMIT));
    token ??= new URLSearchParams(body).get('token');
  } catch (error) {
    if (error instanceof BodyTooLargeError) return tooLarge(error, NO_STORE);
    throw error;
  }
  const grant = token ? appSignIns.take(token) : undefined;
  const account = grant && await accountNamed(config.vfs, grant.username);
  if (!grant || !account || account.node.attrs.uid !== grant.uid || loginRefusal(account.node.attrs)) return json({}, 404);
  try {
    const { password } = await newAppPassword(config.vfs, `${USERS_PATH}/${grant.username}`, grant.label, grant.uploads);
    logger.info('an app was let in', { user: grant.username, app: grant.label });
    return json({ server: reachedAt(req, url), loginName: grant.username, appPassword: password });
  } catch (error) {
    logger.warn('an app that was let in got no password', { user: grant.username, error: error instanceof Error ? error.message : String(error) });
    return json({}, 404);
  }
}
