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
 * kept elsewhere, such as a hosted game's in `/var`, is reached from the node the link opens.
 *
 * What lets a socket open has to go on doing so (`../socket-grants.ts`): it closes with 4403 once its
 * session has signed out or signed in as someone else, or its access — its account's groups counted
 * as they are now, the link's creator's for a connection through a link — no longer reaches the node.
 *
 * What is refused before the socket opens is said in its close frame, which a page can read, as
 * 4000 + the HTTP status the same refusal would get (`NODE_SOCKET_CLOSE`).
 */

import { ADMIN_ACCESS, ADMIN_UID, GUEST_ACCESS, isVisitor, linkLive, storedAccess, verifyAccess } from '../../../lib/access/mod.ts';
import { withGroupsOfNow } from '../../../lib/auth/member-gids.ts';
import { NODE_SOCKET_CLOSE } from '../../../lib/api/node-socket.ts';
import type { Access } from '../../../lib/access/types.ts';
import { holdLinkSocket, isLinkExpired, linkSocketAccess, readLinkRecord } from '../../../lib/links/mod.ts';
import { createLogger } from '../../../managers/logger/mod.ts';
import { isStreamReader, STREAM_READER_BUFFER } from '../../../registries/stream/types.ts';
import type { ResourceHandleIf } from '../../../registries/types.ts';
import type { NodeId } from '../../../vfs/node.ts';
import { NodeAccessDeniedError, type NodeEntry, NodeFrozenError, NodeNotFoundError, NodeReadonlyError } from '../../../vfs/mod.ts';
import { isSocketConnection, type SocketConnection } from '../../../registries/socket/types.ts';
import { isSessionNode } from '../../../vfs/types/session.ts';
import { NODE_TYPE_SOCKET } from '../../../vfs/types/socket.ts';
import { NODE_TYPE_STREAM } from '../../../vfs/types/stream.ts';
import { getSession, refusesGuest } from '../session.ts';
import type { SocketGrants } from '../socket-grants.ts';
import type { HttpServerConfig } from '../types.ts';
import { type OpenSockets, type ServerSocket, serverSocket } from '../ws/open-sockets.ts';

const logger = createLogger('http-file-socket');

/** How much a reader's socket may have unsent before the next chunk waits: past it, the stream's queue fills instead. */
const SOCKET_HIGH_WATER = 1024 * 1024;

type Mode = 'r' | 'w' | 'rw';
type Refusal = { code: number; reason: string };
/** Whom a socket acts as: its access, whether it counts as a visitor's, and the session it acts as, when it does. */
type Grant = { access: Access; visitor: boolean; sessionPath?: string };
/** The share link a visitor's socket was opened through, and until when it lasts. */
type ViaLink = { id: string; expiresAt?: number };
type SocketConfig = HttpServerConfig & { sockets: OpenSockets; grants: SocketGrants };
/** A node open for a socket. */
type OpenNode = { handle: ResourceHandleIf; id: NodeId };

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
  const { access: signedIn, sessionPath } = await getSession(config, req.headers, { create: false, refresh: false });
  if (await refusesGuest(config, signedIn)) return refusal(NODE_SOCKET_CLOSE.signIn, 'sign in first');
  const access = await withGroupsOfNow(config.vfs, signedIn);
  if (!access) return refusal(NODE_SOCKET_CLOSE.forbidden, 'the account is disabled or gone');
  return { access, visitor: isVisitor(access), ...(sessionPath ? { sessionPath } : {}) };
}

/** Open the node at `path` as `access`, or say why not; a connection's messages go over `port` when it is given. */
async function openNode(config: SocketConfig, access: Access, path: string, mode: Mode, port?: MessagePort): Promise<OpenNode | Refusal> {
  try {
    const entry = await config.vfs.resolvePath(access, path);
    const node = await config.vfs.get(access, entry);
    if (node.type === NODE_TYPE_SOCKET) {
      if (mode !== 'rw') return refusal(NODE_SOCKET_CLOSE.badRequest, `a socket node is connected to, with mode=rw; ${path} is one`);
      return { handle: await config.vfs.open(access, entry, { mode: 'r+', port }), id: node.id };
    }
    if (node.type !== NODE_TYPE_STREAM) return refusal(NODE_SOCKET_CLOSE.badRequest, `a socket opens a stream or a socket node; ${path} is a ${node.type}`);
    if (mode === 'rw') return refusal(NODE_SOCKET_CLOSE.badRequest, 'a stream is read or written, not both: open one socket for each, or use a socket node');
    return { handle: await config.vfs.open(access, entry, { mode }), id: node.id };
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
 * The socket node at `path` as a share link's visitor (`access`) connects to it, with the link's
 * creator's access, when the link was made with `--sockets`, the path is under what it opens, the
 * node made before the link or since, and the visitor reaches it there (`reachesThroughLink`).
 * Undefined for anything else.
 */
async function socketThroughLink(vfs: SocketConfig['vfs'], access: Access, path: string): Promise<{ creator: Access; entry: NodeEntry; link: ViaLink } | undefined> {
  const link = access.link;
  if (!link?.uid || !linkLive(access)) return undefined;
  const creator = await linkSocketAccess(vfs, link.id);
  const root = creator?.opens.find((opened) => path.startsWith(opened === '/' ? '/' : `${opened}/`));
  if (!creator || root === undefined) return undefined;
  if (!await reachesThroughLink(vfs, access, creator.access.uid, root, path)) return undefined;
  const entry = await vfs.resolvePath(creator.access, path);
  if ((await vfs.get(creator.access, entry)).type !== NODE_TYPE_SOCKET) return undefined;
  return { creator: creator.access, entry, link: { id: link.id, ...(creator.expiresAt !== undefined ? { expiresAt: creator.expiresAt } : {}) } };
}

/**
 * Connect a share link's visitor to the socket node at `path` as the link's creator
 * (`socketThroughLink`). Undefined for what the link does not connect to, which is then opened as the
 * visitor, and refused like any write of theirs.
 */
async function openThroughLink(config: SocketConfig, access: Access, path: string, port?: MessagePort): Promise<OpenNode & { link: ViaLink } | Refusal | undefined> {
  try {
    const through = await socketThroughLink(config.vfs, access, path);
    if (!through) return undefined;
    return { handle: await config.vfs.open(through.creator, through.entry, { mode: 'r+', port }), id: through.entry.id, link: through.link };
  } catch (error) {
    const refused = openRefusal(error, path);
    if (refused) return refused;
    throw error;
  }
}

/** Whom the socket `grant` opened acts as now, or undefined when its sign-in is over: signed out, another's, or its account gone. */
async function accessNow(config: SocketConfig, grant: Grant): Promise<Access | undefined> {
  if (grant.sessionPath === undefined) return await withGroupsOfNow(config.vfs, grant.access);
  const session = await config.vfs.get(ADMIN_ACCESS, grant.sessionPath).catch((error) => {
    if (error instanceof NodeNotFoundError) return undefined;
    throw error;
  });
  const access = session && isSessionNode(session) && !session.attrs.expired ? storedAccess(session.attrs.access) : GUEST_ACCESS;
  // Someone signed in reads and writes in their own name, which a session signed out or in anew no longer has.
  if (!isVisitor(grant.access) && access.uid !== grant.access.uid) return undefined;
  if (await refusesGuest(config, access)) return undefined;
  return await withGroupsOfNow(config.vfs, access);
}

/** Whether `access` opens the node `id` in `mode` at `path`, through its share link when the socket was (`throughLink`). */
async function opensAt(vfs: SocketConfig['vfs'], access: Access, path: string, { id, mode, throughLink }: Pick<Opened, 'id' | 'mode' | 'throughLink'>): Promise<boolean> {
  try {
    const through = throughLink ? await socketThroughLink(vfs, access, path) : undefined;
    if (throughLink && !through) return false;
    const as = through?.creator ?? access;
    const node = await vfs.get(as, through?.entry ?? await vfs.resolvePath(as, path));
    return node.id === id && (mode === 'rw' ? ['r', 'w'] as const : [mode]).every((level) => verifyAccess(as, node.props, level));
  } catch (error) {
    if (error instanceof NodeNotFoundError || error instanceof NodeAccessDeniedError) return false;
    throw error;
  }
}

/**
 * Whether what opened a socket would open it now, at its path or at another its node has. True as
 * well once the node, or the share link the socket was opened through, is gone: those end it
 * themselves, with 4410.
 */
async function stillOpens(config: SocketConfig, opened: Opened): Promise<boolean> {
  const { vfs } = config;
  const { id, path, grant, link } = opened;
  if ((await vfs.getNodesByIds(ADMIN_ACCESS, [id])).size === 0) return true;
  if (link) {
    const record = await readLinkRecord(vfs, link.id);
    if (!record || isLinkExpired(record.attrs)) return true;
  }
  const access = await accessNow(config, grant);
  if (!access) return false;
  if (await opensAt(vfs, access, path, opened)) return true;
  for (const other of (await vfs.resolveIdPaths(ADMIN_ACCESS, [id])).get(id) ?? []) {
    if (other !== path && await opensAt(vfs, access, other, opened)) return true;
  }
  return false;
}

/** Close `socket` with `code` and `reason` once it is open, or now when it is. */
const closeSocket = (socket: WebSocket, code: number, reason: string): void => serverSocket(socket).close(code, reason);

/**
 * A node opened for a socket, whom it was opened as, and what its socket is counted against and
 * closed by: the share link its access holds, and whether the link's creator's access opened it.
 */
type Opened = OpenNode & { path: string; mode: Mode; grant: Grant; visitor?: string; link?: ViaLink; throughLink?: boolean };

/**
 * Open the node a WebSocket upgrade on `/file/<path>` asks for, or say why not: in the close frame of
 * a socket that opens first (a `Refusal`, with whose visitor it is counted as), or, for a visitor over
 * its share of sockets, with 429 before the upgrade, as a shell's socket is.
 */
async function openForSocket(
  config: SocketConfig,
  req: Request,
  url: URL,
  from: string | undefined,
  port?: MessagePort,
): Promise<Opened | (Refusal & { visitor?: string }) | Response> {
  const path = decodeURIComponent(url.pathname.replace('/file', ''));
  const mode = url.searchParams.get('mode');
  if (path.split('/').some((segment) => segment === '.' || segment === '..')) return refusal(NODE_SOCKET_CLOSE.notFound, `no node at ${path}`);
  if (mode !== 'r' && mode !== 'w' && mode !== 'rw') return refusal(NODE_SOCKET_CLOSE.badRequest, 'say how the node is opened: mode=r, mode=w or mode=rw');

  const grant = await socketAccess(config, req, url, path, mode);
  if ('code' in grant) return grant;
  const visitor = grant.visitor ? from ?? '' : undefined;
  if (visitor !== undefined && !config.sockets.admitsVisitor(visitor)) {
    logger.warn('refused a visitor socket over the limit', { from });
    return new Response('too many connections', { status: 429, headers: { 'Retry-After': '60' } });
  }
  const through = mode === 'rw' ? await openThroughLink(config, grant.access, path, port) : undefined;
  if (through && 'handle' in through) return { ...through, path, mode, grant, visitor, throughLink: true };
  const node = through ?? await openNode(config, grant.access, path, mode, port);
  if ('code' in node) return { ...node, visitor };
  const { link } = grant.access;
  return { ...node, path, mode, grant, visitor, ...(link?.uid ? { link: { id: link.id, expiresAt: link.expiresAt } } : {}) };
}

/** Close `socket` when what let it open is taken back: its share link, or its access to the node. */
function endWithGrant(config: SocketConfig, socket: ServerSocket, opened: Opened, from: string | undefined): void {
  const { path, mode, grant, link, throughLink } = opened;
  if (throughLink) logger.info('a share link connected to a socket node', { link: link?.id, path, from });
  else logger.debug('a socket opened a node', { path, mode, from });
  if (link) endWithLink(config, socket, link);
  config.grants.hold(socket, { id: opened.id, path, sessionPath: grant.sessionPath, stands: () => stillOpens(config, opened) });
}

/**
 * Answer a WebSocket upgrade on `/file/<path>`: the socket, which then reads or writes the node, or
 * closes at once with why it may not.
 */
export async function handleFileSocket(config: SocketConfig, req: Request, url: URL, from: string | undefined): Promise<Response> {
  const opened = await openForSocket(config, req, url, from);
  if (opened instanceof Response) return opened;
  const { socket, response } = config.sockets.upgrade(req, opened.visitor);
  socket.binaryType = 'arraybuffer';
  if ('code' in opened) {
    closeSocket(socket, opened.code, opened.reason);
    return response;
  }
  endWithGrant(config, serverSocket(socket), opened, from);
  const { handle, path, mode } = opened;
  if (mode === 'w') writeFromSocket(socket, handle, path);
  else if (mode === 'r') readIntoSocket(socket, handle, path);
  else connectSocket(socket, handle, path);
  return response;
}

/**
 * Connect `socket`, which the HTTP front holds, to the socket node its request names, its messages
 * going over `port`: the connection, or why there is none, as `openForSocket` says it. The socket
 * closes when the connection ends, and the other way round.
 */
export async function connectFrontSocket(
  config: SocketConfig,
  req: Request,
  url: URL,
  from: string | undefined,
  port: MessagePort,
  socket: ServerSocket,
): Promise<SocketConnection | Refusal | Response> {
  const opened = await openForSocket(config, req, url, from, port);
  if (opened instanceof Response || 'code' in opened) return opened;
  const { handle, path, visitor } = opened;
  if (!isSocketConnection(handle)) throw new Error(`${path} opened as no connection`);
  config.sockets.count(socket, visitor);
  endWithGrant(config, socket, opened, from);
  socket.onClose(() => void handle.close().catch(() => {}));
  // The messages go over the port, so a read answers only once the connection has ended.
  void handle.read(1).then(() => {
    const end = connectionEnd(handle);
    socket.close(end.code, end.reason);
  }, () => {});
  return handle;
}

/** The longest a timer waits at once: a longer delay fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Close `socket` with 4410 when the link it was opened through is turned off, or once it has
 * expired: its expiry is read again when it comes, so one put off since keeps the socket open.
 */
function endWithLink(config: SocketConfig, socket: ServerSocket, link: ViaLink): void {
  const end = (reason: string) => socket.close(NODE_SOCKET_CLOSE.gone, reason);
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
  socket.onClose(() => {
    clearTimeout(timer);
    release();
  });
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

/** Why the connection `handle` ended, as its socket's close frame says it. */
const connectionEnd = (handle: ResourceHandleIf): Refusal =>
  isSocketConnection(handle) && handle.behind ? fellBehind : refusal(NODE_SOCKET_CLOSE.ended, 'the connection ended');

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
  writeMessages(socket, handle, path, () => done.signal.aborted, close, refusal(NODE_SOCKET_CLOSE.ended, 'the connection ended'));
  socket.addEventListener('close', () => {
    done.abort();
    void handle.close().catch(() => {});
  }, { once: true });
  sendReads(socket, handle, path, done.signal, () => connectionEnd(handle));
}
