/**
 * A node held open over a WebSocket, binary both ways:
 *
 *   GET /file/<stream>?mode=w   (Upgrade: websocket)  the socket is the stream's writer while it is
 *                               open: each binary message one write; its close ends the stream
 *   GET /file/<stream>?mode=r   (Upgrade: websocket)  each chunk the reader is given, one binary
 *                               message; the stream's end closes the socket
 *   GET /file/<socket>?mode=rw  (Upgrade: websocket)  a connection to the socket's listener while it
 *                               is open: each binary message one message to it, each message from it
 *                               one binary message; the connection's end closes the socket
 *
 * A `stream` node opens read or written, never both; a `socket` node only as a connection, for
 * two-way traffic. The socket acts as the session its cookie names, or as a file ticket's access
 * (`?ticket=`, which only reads), when the cookie is not read. Whether the access may is the node's
 * ordinary read or write check, but for a share link's visitor connecting to a socket node under a link made with `--sockets`:
 * that connects as the link's creator, and closes when the link expires or is turned off. A softlink
 * below what the link opens is followed when its creator or an administrator made it, so a socket
 * kept elsewhere, such as a hosted game's in `/var`, is reached from the node the link opens. A
 * socket a session opens only through a private group it has on closes when it turns the group off.
 *
 * What is refused before the socket opens is said in its close frame, which a page can read, as
 * 4000 + the HTTP status the same refusal would get (`NODE_SOCKET_CLOSE`).
 */

import { ADMIN_UID, isVisitor, linkLive, verifyAccess } from '../../../lib/access/mod.ts';
import { holdPrivateGroupSocket, privateGidsOn, withPrivateGroupsOff } from '../../../lib/auth/private-groups.ts';
import type { GroupId } from '../../../lib/mode/types.ts';
import { NODE_SOCKET_CLOSE } from '../../../lib/api/node-socket.ts';
import type { Access } from '../../../lib/access/types.ts';
import { holdLinkSocket, isLinkExpired, linkSocketAccess, readLinkRecord } from '../../../lib/links/mod.ts';
import { createLogger } from '../../../managers/logger/mod.ts';
import { isStreamReader, STREAM_READER_BUFFER } from '../../../registries/stream/types.ts';
import type { ResourceHandleIf } from '../../../registries/types.ts';
import { NodeAccessDeniedError, NodeFrozenError, NodeNotFoundError, NodeReadonlyError } from '../../../vfs/mod.ts';
import { isSocketConnection } from '../../../registries/socket/types.ts';
import { NODE_TYPE_SOCKET } from '../../../vfs/types/socket.ts';
import { NODE_TYPE_STREAM } from '../../../vfs/types/stream.ts';
import { getSession, refusesGuest } from '../session.ts';
import type { HttpServerConfig } from '../types.ts';
import type { OpenSockets } from '../ws/open-sockets.ts';

const logger = createLogger('http-file-socket');

/** How much a reader's socket may have unsent before the next chunk waits: past it, the stream's queue fills instead. */
const SOCKET_HIGH_WATER = 1024 * 1024;

type Mode = 'r' | 'w' | 'rw';
type Refusal = { code: number; reason: string };
/** Whom a socket acts as: its access, whether it counts as a visitor's, and the session it acts as, when it does. */
type Grant = { access: Access; visitor: boolean; sessionPath?: string };
/** The share link a visitor's connection to a socket node was opened through, and until when it lasts. */
type ViaLink = { id: string; expiresAt?: number };
type SocketConfig = HttpServerConfig & { sockets: OpenSockets };

/** Whether `req` asks to become a WebSocket. */
export const isWebSocketUpgrade = (req: Request): boolean => req.headers.get('upgrade')?.toLowerCase() === 'websocket';

const refusal = (code: number, reason: string): Refusal => ({ code, reason });

/** A failure to open a node, as its socket's close frame says it. */
function openRefusal(error: unknown, path: string): Refusal | undefined {
  if (error instanceof NodeNotFoundError) return refusal(NODE_SOCKET_CLOSE.notFound, `no node at ${path}`);
  if (error instanceof NodeAccessDeniedError) return refusal(NODE_SOCKET_CLOSE.forbidden, `no access to ${path}`);
  if (error instanceof NodeFrozenError || error instanceof NodeReadonlyError) return refusal(NODE_SOCKET_CLOSE.forbidden, `${path} cannot be written`);
  if (error instanceof Error && error.message === 'the stream has a writer already') return refusal(NODE_SOCKET_CLOSE.conflict, `${path} has a writer already`);
  if (error instanceof Error && error.message === 'nobody listens on the socket') return refusal(NODE_SOCKET_CLOSE.unavailable, `nobody listens on ${path}`);
  if (error instanceof Error && error.message === 'the socket has too many connections waiting') {
    return refusal(NODE_SOCKET_CLOSE.unavailable, `${path} has too many connections waiting`);
  }
  return undefined;
}

/** Whom a socket acts as, or why it may not open: a ticket as `GET /file` takes one, or the session. */
async function socketAccess(config: SocketConfig, req: Request, url: URL, path: string, mode: Mode): Promise<Grant | Refusal> {
  const ticket = url.searchParams.get('ticket');
  if (ticket !== null) {
    if (mode !== 'r') return refusal(NODE_SOCKET_CLOSE.forbidden, 'a ticket reads a node; it does not write one');
    const access = config.devices?.fileTicketAccess(ticket, path);
    return access ? { access, visitor: isVisitor(access) } : refusal(NODE_SOCKET_CLOSE.forbidden, 'the ticket has run out or is for another file');
  }
  const { access, sessionPath } = await getSession(config, req.headers, { create: false, refresh: false });
  if (await refusesGuest(config, access)) return refusal(NODE_SOCKET_CLOSE.signIn, 'sign in first');
  return { access, visitor: isVisitor(access), sessionPath };
}

/**
 * The private groups on in `access` that opening the node at `path` with `mode` takes: all of them
 * when it could not be opened with them off, none when it could.
 */
async function privateGroupsTaken(config: SocketConfig, access: Access, path: string, mode: Mode): Promise<GroupId[]> {
  const on = privateGidsOn(access);
  if (on.length === 0) return [];
  const without = withPrivateGroupsOff(access);
  try {
    const node = await config.vfs.get(without, await config.vfs.resolvePath(without, path));
    const levels = mode === 'r' ? ['r' as const] : mode === 'w' ? ['w' as const] : ['r' as const, 'w' as const];
    if (levels.every((level) => verifyAccess(without, node.props, level))) return [];
  } catch {
    // not reached without them
  }
  return on;
}

/** Open the node at `path` as `access`, or say why not. */
async function openNode(config: SocketConfig, access: Access, path: string, mode: Mode): Promise<ResourceHandleIf | Refusal> {
  try {
    const entry = await config.vfs.resolvePath(access, path);
    const node = await config.vfs.get(access, entry);
    if (node.type === NODE_TYPE_SOCKET) {
      if (mode !== 'rw') return refusal(NODE_SOCKET_CLOSE.badRequest, `a socket node is connected to, with mode=rw; ${path} is one`);
      return await config.vfs.open(access, entry, { mode: 'r+' });
    }
    if (node.type !== NODE_TYPE_STREAM) return refusal(NODE_SOCKET_CLOSE.badRequest, `a socket opens a stream or a socket node; ${path} is a ${node.type}`);
    if (mode === 'rw') return refusal(NODE_SOCKET_CLOSE.badRequest, 'a stream is read or written, not both: open one socket for each, or use a socket node');
    return await config.vfs.open(access, entry, { mode });
  } catch (error) {
    const refused = openRefusal(error, path);
    if (refused) return refused;
    throw error;
  }
}

/**
 * Whether a share link's visitor (`access`) reaches `path`, below `root`, which the link opens: every
 * node on the way, up to the first softlink below `root` when there is one, which counts only when
 * the link's creator (`creator`) or an administrator made it. A softlink someone else put in what
 * the link opens never leads its visitor to the creator's sockets elsewhere.
 */
async function reachesThroughLink(vfs: SocketConfig['vfs'], access: Access, creator: number, root: string, path: string): Promise<boolean> {
  const below = path.slice(root === '/' ? 1 : root.length + 1).split('/');
  for (let at = 1; at <= below.length; at++) {
    const step = `${root === '/' ? '' : root}/${below.slice(0, at).join('/')}`;
    const node = await vfs.get(access, await vfs.resolvePath(access, step, { readlink: true }));
    if (node.props.softlink) return node.props.uid === creator || node.props.uid === ADMIN_UID;
  }
  return true;
}

/**
 * Connect a share link's visitor to the socket node at `path` as the link's creator, when the link
 * was made with `--sockets`, the path is under what it opens, the node made before the link or
 * since, and the visitor reaches it there (`reachesThroughLink`). Undefined for anything else, which
 * is then opened as the visitor, and refused like any write of theirs.
 */
async function openThroughLink(config: SocketConfig, access: Access, path: string): Promise<{ handle: ResourceHandleIf; link: ViaLink } | Refusal | undefined> {
  const link = access.link;
  if (!link?.uid || !linkLive(access)) return undefined;
  try {
    const creator = await linkSocketAccess(config.vfs, link.id);
    const root = creator?.opens.find((opened) => path.startsWith(opened === '/' ? '/' : `${opened}/`));
    if (!creator || root === undefined) return undefined;
    if (!await reachesThroughLink(config.vfs, access, creator.access.uid, root, path)) return undefined;
    const opened = await config.vfs.resolvePath(creator.access, path);
    if ((await config.vfs.get(creator.access, opened)).type !== NODE_TYPE_SOCKET) return undefined;
    const handle = await config.vfs.open(creator.access, opened, { mode: 'r+' });
    return { handle, link: { id: link.id, ...(creator.expiresAt !== undefined ? { expiresAt: creator.expiresAt } : {}) } };
  } catch (error) {
    const refused = openRefusal(error, path);
    if (refused) return refused;
    throw error;
  }
}

/** Close `socket` with `code` and `reason` once it is open, or now when it is. */
function closeSocket(socket: WebSocket, code: number, reason: string): void {
  const close = () => {
    try {
      socket.close(code, reason);
    } catch { /* closing already */ }
  };
  if (socket.readyState === WebSocket.CONNECTING) socket.addEventListener('open', close, { once: true });
  else if (socket.readyState === WebSocket.OPEN) close();
}

/**
 * Answer a WebSocket upgrade on `/file/<path>`: the socket, which then reads or writes the node, or
 * closes at once with why it may not. Only a visitor over its share of sockets is refused before
 * the upgrade, with 429, as a shell's socket is.
 */
export async function handleFileSocket(config: SocketConfig, req: Request, url: URL, from: string | undefined): Promise<Response> {
  const path = decodeURIComponent(url.pathname.replace('/file', ''));
  const asked = url.searchParams.get('mode');
  const mode = asked === 'r' || asked === 'w' || asked === 'rw' ? asked : undefined;

  let opened: ResourceHandleIf | Refusal;
  let visitor: string | undefined;
  let viaLink: ViaLink | undefined;
  let heldBy: { sessionPath: string; gids: GroupId[] } | undefined;
  if (path.split('/').some((segment) => segment === '.' || segment === '..')) {
    opened = refusal(NODE_SOCKET_CLOSE.notFound, `no node at ${path}`);
  } else if (!mode) {
    opened = refusal(NODE_SOCKET_CLOSE.badRequest, 'say how the node is opened: mode=r, mode=w or mode=rw');
  } else {
    const grant = await socketAccess(config, req, url, path, mode);
    if ('code' in grant) {
      opened = grant;
    } else {
      if (grant.visitor) {
        visitor = from ?? '';
        if (!config.sockets.admitsVisitor(visitor)) {
          logger.warn('refused a visitor socket over the limit', { from });
          return new Response('too many connections', { status: 429, headers: { 'Retry-After': '60' } });
        }
      }
      const through = mode === 'rw' ? await openThroughLink(config, grant.access, path) : undefined;
      if (through && 'handle' in through) {
        opened = through.handle;
        viaLink = through.link;
      } else {
        opened = through ?? await openNode(config, grant.access, path, mode);
        if (grant.sessionPath && !('code' in opened)) {
          const gids = await privateGroupsTaken(config, grant.access, path, mode);
          if (gids.length > 0) heldBy = { sessionPath: grant.sessionPath, gids };
        }
      }
    }
  }

  const { socket, response } = config.sockets.upgrade(req, visitor);
  socket.binaryType = 'arraybuffer';
  if ('code' in opened) {
    closeSocket(socket, opened.code, opened.reason);
    return response;
  }

  const handle = opened;
  if (viaLink) {
    logger.info('a share link connected to a socket node', { link: viaLink.id, path, from });
    endWithLink(config, socket, viaLink);
  } else {
    logger.debug('a socket opened a node', { path, mode, from });
  }
  if (heldBy) {
    const release = holdPrivateGroupSocket(heldBy.sessionPath, heldBy.gids, (reason) => closeSocket(socket, NODE_SOCKET_CLOSE.forbidden, reason));
    socket.addEventListener('close', release, { once: true });
  }
  if (mode === 'w') writeFromSocket(socket, handle, path);
  else if (mode === 'r') readIntoSocket(socket, handle, path);
  else connectSocket(socket, handle, path);
  return response;
}

/** The longest a timer waits at once: a longer delay fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Close `socket` with 4410 when the link it connected through is turned off, or once it has
 * expired: its expiry is read again when it comes, so one put off since keeps the socket open.
 */
function endWithLink(config: SocketConfig, socket: WebSocket, link: ViaLink): void {
  const end = (reason: string) => closeSocket(socket, NODE_SOCKET_CLOSE.gone, reason);
  const release = holdLinkSocket(link.id, end);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (expiresAt: number | undefined) => {
    if (expiresAt === undefined) return;
    timer = setTimeout(async () => {
      const record = await readLinkRecord(config.vfs, link.id);
      if (!record) return end('the link was turned off');
      if (isLinkExpired(record.attrs)) return end('the link has expired');
      arm(record.attrs.expiresAt);
    }, Math.max(0, Math.min(expiresAt - Date.now(), MAX_TIMER_MS)));
  };
  arm(link.expiresAt);
  socket.addEventListener('close', () => {
    clearTimeout(timer);
    release();
  }, { once: true });
}

/**
 * Each binary message the socket receives, one write of `handle`'s, while `closing` says no; one
 * that is not binary or is too large closes the socket, and so does a write that fails, with `failed`.
 */
function writeMessages(
  socket: WebSocket,
  handle: ResourceHandleIf,
  path: string,
  closing: () => boolean,
  close: (code: number, reason: string) => void,
  failed: Refusal,
): void {
  socket.addEventListener('message', (event) => {
    if (closing()) return;
    if (!(event.data instanceof ArrayBuffer)) return close(NODE_SOCKET_CLOSE.unsupported, 'binary messages only');
    if (event.data.byteLength > STREAM_READER_BUFFER) return close(NODE_SOCKET_CLOSE.tooBig, `a message is at most ${STREAM_READER_BUFFER} bytes`);
    handle.write(new Uint8Array(event.data)).catch((error) => {
      logger.debug('a socket could not write its node', { path, error: String(error) });
      close(failed.code, failed.reason);
    });
  });
}

/**
 * Each chunk `handle` reads, one binary message, until it reads its end, `done` aborts or the socket
 * closes; at its end the socket closes with what `ended` says.
 */
function sendReads(socket: WebSocket, handle: ResourceHandleIf, path: string, done: AbortSignal, ended: () => Refusal): void {
  const pump = async () => {
    if (socket.readyState === WebSocket.CONNECTING) await new Promise((resolve) => socket.addEventListener('open', resolve, { once: true }));
    while (!done.aborted && socket.readyState === WebSocket.OPEN) {
      // A slow client's unsent bytes wait in the node's queue for it, where its limit applies.
      while (socket.bufferedAmount > SOCKET_HIGH_WATER && !done.aborted) await new Promise((resolve) => setTimeout(resolve, 10));
      // A read answers at most one write, whole when it is no larger than this.
      const chunk = await handle.read(STREAM_READER_BUFFER, done);
      if (chunk.length === 0) break;
      if (socket.readyState !== WebSocket.OPEN) break;
      socket.send(chunk as Uint8Array<ArrayBuffer>);
    }
    if (done.aborted) return;
    const end = ended();
    closeSocket(socket, end.code, end.reason);
  };
  pump().catch((error) => {
    if (done.aborted) return;
    logger.info('a node ended under its socket', { path, error: String(error) });
    closeSocket(socket, NODE_SOCKET_CLOSE.failed, 'the node failed');
  });
}

/** Why a reader fell behind, as its socket's close frame says it. */
const fellBehind = refusal(NODE_SOCKET_CLOSE.behind, `fell more than ${STREAM_READER_BUFFER} bytes behind`);

/** Each binary message the socket receives is one write of the stream's; the socket's close is the writer's. */
function writeFromSocket(socket: WebSocket, handle: ResourceHandleIf, path: string): void {
  let closing = false;
  const close = (code: number, reason: string) => {
    closing = true;
    closeSocket(socket, code, reason);
  };
  const removed = refusal(NODE_SOCKET_CLOSE.gone, 'the stream was removed');
  writeMessages(socket, handle, path, () => closing, close, removed);
  // The registry closes the writer when the node goes.
  handle.signal.addEventListener('abort', () => {
    if (!closing) close(removed.code, removed.reason);
  }, { once: true });
  socket.addEventListener('close', () => {
    closing = true;
    void handle.close().catch(() => {});
  }, { once: true });
}

/** Each chunk the stream's reader is given is one binary message, until the stream ends or the socket closes. */
function readIntoSocket(socket: WebSocket, handle: ResourceHandleIf, path: string): void {
  const done = new AbortController();
  socket.addEventListener('message', () => closeSocket(socket, NODE_SOCKET_CLOSE.unsupported, 'a reader sends nothing'));
  socket.addEventListener('close', () => {
    done.abort();
    void handle.close().catch(() => {});
  }, { once: true });
  sendReads(socket, handle, path, done.signal, () => isStreamReader(handle) && handle.behind ? fellBehind : refusal(NODE_SOCKET_CLOSE.ended, 'the stream ended'));
}

/**
 * The socket is a connection to a socket node's listener: each binary message it receives one message
 * to the listener, each message from the listener one binary message, until either ends it.
 */
function connectSocket(socket: WebSocket, handle: ResourceHandleIf, path: string): void {
  const done = new AbortController();
  const close = (code: number, reason: string) => {
    done.abort();
    closeSocket(socket, code, reason);
  };
  const ended = () => isSocketConnection(handle) && handle.behind ? fellBehind : refusal(NODE_SOCKET_CLOSE.ended, 'the connection ended');
  writeMessages(socket, handle, path, () => done.signal.aborted, close, refusal(NODE_SOCKET_CLOSE.ended, 'the connection ended'));
  socket.addEventListener('close', () => {
    done.abort();
    void handle.close().catch(() => {});
  }, { once: true });
  sendReads(socket, handle, path, done.signal, ended);
}
