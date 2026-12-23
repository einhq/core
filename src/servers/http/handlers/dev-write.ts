/**
 * What devices write over HTTP, at `/file/dev/<device>` and `/file/dev/<device>/<endpoint>`:
 *
 *   PUT|POST /file/dev/<device>             raw input for its driver: a webhook's body
 *   GET /file/dev/<device>?key=…&…          the same from a button that calls an address: its query
 *   PUT|POST /file/dev/<device>/<endpoint>  a value appended to a log, or written to a control; fixes
 *                                           for a track in whatever form a tracker sends them, a GPX file
 *   GET /file/dev/<device>/<track>?key=…&…  fixes from a tracker that only sends GETs (OsmAnd): its query
 *
 * A device cannot sign in, so it carries its key (`device-key`): `Authorization: Bearer <key>`, or
 * `key=` in the query for a client that only takes a URL. The key opens the device's own folder for
 * what the device reports and nothing else: its input, its logs and its tracks, never a control,
 * which operates the device and has its driver read files as the writer. What it reports is kept as
 * the device's owner, and its driver is told it was the device's and handed no account's access. A
 * phone paired with the EiN app (`device-app`) carries the app's token the same way instead, and its
 * writes, to a control too, are made as the account the app was paired as. Without a key a write is
 * the signed-in session's, as every `/file` write is. A GET without a key is a read, which `get-file`
 * answers.
 *
 * A refused key is answered 403 and logged with the client's address, the same for a device that
 * has none and one that does not exist.
 *
 * A session's write to a control may add `as=<group>`, one of its account's groups: the control is
 * written as the account, and its driver is handed the account showing things as that group sees
 * them (`show-as`), so a screen given a slideshow or a picture so shows only what the group may see.
 *
 * Whether the write may be made is settled before the body is read, and a body is read only up to
 * its limit, 4 MB (64 MB for a track's fixes); a larger one is answered 413.
 */

import { basename } from '@std/path';
import { ADMIN_ACCESS } from '../../../lib/access/constants.ts';
import type { Access } from '../../../lib/access/types.ts';
import { withoutShowAs } from '../../../lib/access/verify-access.ts';
import { ShowAsError, showAsGroupNamed } from '../../../lib/auth/show-as.ts';
import { accessOfUid } from '../../../lib/auth/member-gids.ts';
import { DEV_PATH } from '../../../lib/paths.ts';
import { appAccess, appTokenDevice, DeviceError, findAppToken, isDeviceKey, touchAppToken } from '../../../managers/devices/mod.ts';
import { createLogger } from '../../../managers/logger/mod.ts';
import { LogHandle } from '../../../registries/log/log-handle.ts';
import { assertAccess } from '../../../vfs/assert-access.ts';
import { NodeAccessDeniedError, NodeNotFoundError } from '../../../vfs/errors.ts';
import { NODE_TYPE_CONTROL, NODE_TYPE_DEVICE } from '../../../vfs/types/device.ts';
import { NODE_TYPE_LOG } from '../../../vfs/types/log.ts';
import { BodyTooLargeError, readBody, tooLarge } from '../body-limit.ts';
import { clientAddress } from '../client-address.ts';
import { getSession } from '../session.ts';
import type { HttpServerConfig } from '../types.ts';

const logger = createLogger('http-dev');

/** The most a device's input, a log entry or a control's value may send. */
const BODY_LIMIT = 4 * 1024 * 1024;
/** The most a track's fixes may send: a GPX file of a long trip. */
const TRACK_BODY_LIMIT = 64 * 1024 * 1024;

/** The device and endpoint a `/file/dev/…` path names, or undefined for any other path. */
const devTarget = (pathname: string): { device: string; endpoint?: string; path: string } | undefined => {
  const path = decodeURIComponent(pathname.replace(/^\/file/, '')).replace(/\/+$/, '');
  if (!path.startsWith(`${DEV_PATH}/`)) return undefined;
  const parts = path.slice(DEV_PATH.length + 1).split('/');
  if (parts.length > 2 || parts.some((part) => part === '' || part.startsWith('.'))) return undefined;
  return { device: parts[0], endpoint: parts[1], path };
};

const json = (body: unknown, status = 200, headers: HeadersInit = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { ...headers, 'Content-Type': 'application/json' } });

/** A log's entries from a body: JSON objects (one, a list, or one a line), a bare value kept as `{ value }`. */
const logEntries = (text: string): unknown[] => {
  const asEntry = (parsed: unknown): unknown => typeof parsed === 'object' && parsed !== null ? parsed : { value: parsed };
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed.map(asEntry) : [asEntry(parsed)];
  } catch {
    return text.split('\n').filter((line) => line.trim()).map((line) => {
      try {
        return asEntry(JSON.parse(line));
      } catch {
        return { value: line.trim() };
      }
    });
  }
};

/**
 * A device's write, answered; undefined when the request is not one (another path, or a read),
 * which the `/file` handlers take.
 */
export async function handleDevWrite(config: HttpServerConfig, req: Request, url: URL, remoteAddr: Deno.Addr): Promise<Response | undefined> {
  const target = devTarget(url.pathname);
  if (!target || !config.devices) return undefined;
  const bearer = req.headers.get('authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1];
  const key = bearer ?? url.searchParams.get('key') ?? undefined;
  const reading = req.method === 'GET' || req.method === 'HEAD';
  if (reading && !key) return undefined;
  if (req.method !== 'GET' && req.method !== 'PUT' && req.method !== 'POST') return undefined;

  let access: Access;
  let byDevice = false;
  let responseHeaders: HeadersInit = {};
  const refuse = (reason: string, said = 'Forbidden') => {
    logger.warn('device write refused', { reason, device: target.device, from: clientAddress(req.headers, remoteAddr) });
    return new Response(said, { status: 403 });
  };
  if (key) {
    if (appTokenDevice(key) !== undefined) {
      const app = await findAppToken(config.vfs, key);
      if (!app || app.device !== target.device) return refuse('not the app token of this device');
      const user = await appAccess(config.vfs, app.by);
      if (!user) return refuse('the account the app was paired as may not sign in');
      await touchAppToken(config.vfs, app, clientAddress(req.headers, remoteAddr));
      access = user;
    } else {
      if (!(await isDeviceKey(config.vfs, target.device, key))) return refuse('not the device key');
      const device = await config.vfs.get(ADMIN_ACCESS, `${DEV_PATH}/${target.device}`);
      const owner = await accessOfUid(config.vfs, device.props.uid);
      if (!owner) return refuse("the device's owner has no active account");
      access = owner;
      byDevice = true;
    }
  } else {
    const session = await getSession(config, req.headers, { create: false });
    access = session.access;
    responseHeaders = session.responseHeaders;
  }

  const shownAs = url.searchParams.get('as');
  if (shownAs !== null) {
    if (key || !target.endpoint) return new Response('as= is for a signed-in write to a control', { status: 400, headers: responseHeaders });
    try {
      access = await showAsGroupNamed(config.vfs, access, shownAs);
    } catch (error) {
      if (error instanceof ShowAsError) return new Response(error.message, { status: 400, headers: responseHeaders });
      throw error;
    }
  }
  const own = withoutShowAs(access);

  const query = new URLSearchParams(url.searchParams);
  query.delete('key');
  query.delete('as');
  const contentType = req.headers.get('content-type') ?? '';
  const by = key ? `device:${target.device}` : undefined;

  try {
    const node = await config.vfs.get(own, target.path);
    if (!target.endpoint && node.type !== NODE_TYPE_DEVICE) return undefined;
    if (target.endpoint && node.type !== NODE_TYPE_CONTROL && node.type !== NODE_TYPE_LOG && node.type !== 'track') {
      return new Response(`${basename(target.path)} is a ${node.type}, not an endpoint`, { status: 400, headers: responseHeaders });
    }
    // Refused before the body is read, so a write nobody may make costs nothing to send.
    if (byDevice && node.type === NODE_TYPE_CONTROL) {
      return refuse(`the device key does not write its control ${target.endpoint}`, "a device's key writes what the device reports, never a control: sign in to write it");
    }
    if (shownAs !== null && node.type !== NODE_TYPE_CONTROL) return new Response('as= is for a signed-in write to a control', { status: 400, headers: responseHeaders });
    assertAccess(own, node, 'w');
    const bytes = reading ? new Uint8Array(0) : await readBody(req, node.type === 'track' ? TRACK_BODY_LIMIT : BODY_LIMIT);

    if (!target.endpoint) {
      const answer = await config.devices.input(access, target.path, { bytes, contentType, query: query.toString(), by, byDevice });
      return json(answer, 200, responseHeaders);
    }

    const text = new TextDecoder().decode(bytes);
    if (node.type === NODE_TYPE_CONTROL) {
      return json(await config.devices.command(access, target.path, text), 200, responseHeaders);
    }
    if (node.type === NODE_TYPE_LOG) {
      const entries = logEntries(text);
      if (entries.length === 0) return new Response('empty body', { status: 400, headers: responseHeaders });
      const handle = await config.vfs.open(access, target.path, { mode: 'a' });
      try {
        if (!(handle instanceof LogHandle)) return new Response('not a log', { status: 400, headers: responseHeaders });
        for (const entry of entries) {
          const ts = (entry as { ts?: string }).ts;
          const at = ts ? new Date(ts) : undefined;
          await handle.appendAt(entry, at && !Number.isNaN(at.getTime()) ? at : undefined);
        }
      } finally {
        await handle.close();
      }
      return json({ appended: entries.length }, 200, responseHeaders);
    }
    return json(await config.devices.fixes(access, target.path, { bytes, contentType, query: query.toString() }), 200, responseHeaders);
  } catch (error) {
    if (error instanceof DeviceError) return new Response(error.message, { status: 400, headers: responseHeaders });
    if (error instanceof BodyTooLargeError) return tooLarge(error, responseHeaders);
    if ((error instanceof NodeNotFoundError || error instanceof NodeAccessDeniedError) && key) return new Response('Forbidden', { status: 403 });
    throw error;
  }
}
