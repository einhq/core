/**
 * The HTTP front, a worker that owns EiN's HTTP port. It carries the WebSockets connected to socket
 * nodes itself, so their messages go on while EiN's own thread is busy, and passes everything else
 * to EiN's server as it came, byte for byte, both ways, over a connection of its own for each
 * client's (`request-reader.ts` tells the requests apart).
 *
 * Whether a request may connect to a socket node is asked of EiN's thread, which answers with the
 * port the connection's messages go over (`messages.ts`).
 */

import { receiveMessageOnPort } from 'node:worker_threads';
import { NODE_SOCKET_CLOSE } from '../../../lib/api/node-socket.ts';
import { SOCKET_BUFFER } from '../../../registries/socket/types.ts';
import { closeReason } from '../ws/close-reason.ts';
import type { ClientAddress, FromFront, ToFront } from './messages.ts';
import { RequestReader } from './request-reader.ts';

const LOOPBACK = '127.0.0.1';

/** How much is read of a connection at once. */
const READ_BYTES = 256 * 1024;

/** How long connections may take to end once the front stops. */
const STOP_MS = 2000;

/** How long to wait after a connection could not be accepted, as with no file descriptor left. */
const ACCEPT_AGAIN_MS = 50;

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<ToFront>) => void) | null;
  postMessage(message: FromFront): void;
};
const tell = (message: FromFront) => scope.postMessage(message);
const failed = (error: unknown) => tell({ type: 'failed', error: error instanceof Error ? error.message : String(error) });

// An error nothing caught fails the front, but not its worker, which goes on until it is told to
// stop: its sockets then close as a stopping server's do.
globalThis.addEventListener('error', (event) => {
  event.preventDefault();
  failed(event.error);
});
globalThis.addEventListener('unhandledrejection', (event) => {
  event.preventDefault();
  failed(event.reason);
});

/** Close what may be closed already. */
function shut(conn: { close(): void }): void {
  try {
    conn.close();
  } catch { /* closed already */ }
}

async function writeAll(conn: Deno.Conn, bytes: Uint8Array): Promise<void> {
  for (let at = 0; at < bytes.length;) at += await conn.write(bytes.subarray(at));
}

type Answer = Extract<ToFront, { type: 'connected' | 'refused' | 'answered' }>;

/** A socket node's connection while it lasts: its page's WebSocket, and the port to its listener. */
type Carried = { socket: WebSocket; port: MessagePort; taken: boolean; waiting: number };

const asked = new Map<number, (answer: Answer) => void>();
const carried = new Map<number, Carried>();
/** The clients whose requests came to the front's own server, by the loopback port they came from. */
const clients = new Map<number, ClientAddress>();
const open = new Set<Promise<void>>();
let nextId = 1;
let listener: Deno.TcpListener | undefined;
let stopping: { code: number; reason: string } | undefined;

/** Close `socket` once it is open, or now when it is. */
function closeSocket(socket: WebSocket, code: number, reason: string): void {
  const close = () => {
    try {
      socket.close(code, closeReason(reason));
    } catch { /* closing already */ }
  };
  if (socket.readyState === WebSocket.CONNECTING) socket.addEventListener('open', close, { once: true });
  else close();
}

/** Answer a request that connects to a socket node: ask EiN's thread, then carry the connection's messages. */
async function connect(req: Request, client: ClientAddress): Promise<Response> {
  const id = nextId++;
  const answer = await new Promise<Answer>((resolve) => {
    asked.set(id, resolve);
    const { pathname, search } = new URL(req.url);
    tell({ type: 'connect', id, target: pathname + search, headers: [...req.headers], client });
  });
  if (answer.type === 'answered') return new Response(answer.body, { status: answer.status, headers: answer.headers });

  let upgraded: { socket: WebSocket; response: Response };
  try {
    upgraded = Deno.upgradeWebSocket(req);
  } catch (error) {
    if (answer.type === 'connected') {
      answer.port.close();
      tell({ type: 'closed', id });
    }
    return new Response(error instanceof Error ? error.message : 'not a WebSocket', { status: 400 });
  }
  const { socket, response } = upgraded;
  socket.binaryType = 'arraybuffer';
  if (answer.type === 'refused') closeSocket(socket, answer.code, answer.reason);
  else carry(id, socket, answer.port);
  return response;
}

/** Pass each binary message of `socket`'s to `port` and each of `port`'s to `socket`, until either ends. */
function carry(id: number, socket: WebSocket, port: MessagePort): void {
  const connection: Carried = { socket, port, taken: false, waiting: 0 };
  carried.set(id, connection);
  const fellBehind = () => closeSocket(socket, NODE_SOCKET_CLOSE.behind, `fell more than ${SOCKET_BUFFER} bytes behind`);
  socket.addEventListener('message', ({ data }) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (!(data instanceof ArrayBuffer)) return closeSocket(socket, NODE_SOCKET_CLOSE.unsupported, 'binary messages only');
    if (data.byteLength > SOCKET_BUFFER) return closeSocket(socket, NODE_SOCKET_CLOSE.tooBig, `a message is at most ${SOCKET_BUFFER} bytes`);
    if (data.byteLength === 0) return;
    if (!connection.taken && (connection.waiting += data.byteLength) > SOCKET_BUFFER) return fellBehind();
    port.postMessage(new Uint8Array(data), [data]);
  });
  socket.addEventListener('close', () => {
    carried.delete(id);
    port.close();
    tell({ type: 'closed', id });
  }, { once: true });
  const listen = () => {
    port.onmessage = ({ data }: MessageEvent<Uint8Array<ArrayBuffer>>) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (socket.bufferedAmount + data.length > SOCKET_BUFFER) return fellBehind();
      socket.send(data);
    };
  };
  if (socket.readyState === WebSocket.OPEN) listen();
  else socket.addEventListener('open', listen, { once: true });
  if (stopping) closeSocket(socket, stopping.code, stopping.reason);
}

/** The connection `id` ended at its listener: what it wrote last is sent, then the socket closes. */
function endCarried(id: number, code: number, reason: string): void {
  const connection = carried.get(id);
  if (!connection) return;
  const { socket, port } = connection;
  const end = () => {
    for (let next = receiveMessageOnPort(port as never); next; next = receiveMessageOnPort(port as never)) {
      if (socket.readyState === WebSocket.OPEN) socket.send(next.message as Uint8Array<ArrayBuffer>);
    }
    closeSocket(socket, code, reason);
  };
  // `onmessage` may hold a message it has taken from the port and not given yet: a turn later it has.
  const last = () => setTimeout(end, 0);
  if (socket.readyState === WebSocket.CONNECTING) socket.addEventListener('open', last, { once: true });
  else last();
}

/**
 * Pass a client's connection on: each request to EiN's server at the loopback port `server`, or to
 * the front's own at `own` when it connects to a socket node, and what each answers back, until
 * either side is done.
 */
async function pass(conn: Deno.TcpConn, server: number, own: number): Promise<void> {
  const { hostname, port } = conn.remoteAddr;
  const client = { hostname, port };
  /** The connection the client's requests go to now, and when all it answered has been sent back. */
  let to: { conn: Deno.TcpConn; front: boolean; done: Promise<void> } | undefined;
  /** Set while one server is left for the other, whose end is then not the client's. */
  let leaving = false;

  const answers = async (from: Deno.TcpConn) => {
    const buffer = new Uint8Array(READ_BYTES);
    try {
      for (let n = await from.read(buffer); n !== null; n = await from.read(buffer)) await writeAll(conn, buffer.subarray(0, n));
    } catch { /* one of them went away */ }
    if (!leaving) shut(conn);
  };
  const reach = async (front: boolean) => {
    if (to?.front === front) return to.conn;
    if (to) {
      leaving = true;
      await to.conn.closeWrite().catch(() => undefined);
      await to.done;
      leave();
      leaving = false;
    }
    const next = await Deno.connect({ hostname: LOOPBACK, port: front ? own : server });
    next.setNoDelay(true);
    if (front) clients.set(next.localAddr.port, client);
    else tell({ type: 'carries', port: next.localAddr.port, client });
    to = { conn: next, front, done: answers(next) };
    return next;
  };
  const leave = () => {
    if (!to) return;
    // Forgotten before it is closed, so its port is never another connection's yet.
    if (to.front) clients.delete(to.conn.localAddr.port);
    else tell({ type: 'carried', port: to.conn.localAddr.port });
    shut(to.conn);
    to = undefined;
  };

  try {
    conn.setNoDelay(true);
    const requests = new RequestReader();
    const buffer = new Uint8Array(READ_BYTES);
    for (let n = await conn.read(buffer); n !== null; n = await conn.read(buffer)) {
      for (const { bytes, request } of requests.read(buffer.subarray(0, n))) {
        const target: Deno.TcpConn = request ? await reach(request.socketNode) : to!.conn;
        await writeAll(target, bytes);
      }
    }
    const rest = requests.rest();
    if (rest.length > 0) await writeAll(await reach(false), rest);
    // The client sends no more, but may still wait for its answer.
    if (to) {
      await to.conn.closeWrite();
      await to.done;
    }
  } catch {
    /* either side went away */
  } finally {
    leave();
    shut(conn);
  }
}

function listen({ hostname, port, server }: Extract<ToFront, { type: 'listen' }>): void {
  const accepting = listener = Deno.listen({ hostname, port });
  const own = Deno.serve({ hostname: LOOPBACK, port: 0, onListen: () => {} }, (req, info) => {
    const client = clients.get(info.remoteAddr.port);
    return client ? connect(req, client) : new Response('Forbidden', { status: 403 });
  });
  void (async () => {
    while (!stopping) {
      try {
        const passing = pass(await accepting.accept(), server, own.addr.port).finally(() => open.delete(passing));
        open.add(passing);
      } catch {
        if (!stopping) await new Promise((resolve) => setTimeout(resolve, ACCEPT_AGAIN_MS));
      }
    }
  })();
  tell({ type: 'listening', hostname: accepting.addr.hostname, port: accepting.addr.port });
}

async function stop(code: number, reason: string): Promise<void> {
  stopping = { code, reason };
  if (listener) shut(listener);
  for (const { socket } of carried.values()) closeSocket(socket, code, reason);
  await Promise.race([Promise.all(open), new Promise((resolve) => setTimeout(resolve, STOP_MS))]);
  tell({ type: 'stopped' });
}

scope.onmessage = ({ data: message }) => {
  switch (message.type) {
    case 'listen':
      try {
        listen(message);
      } catch (error) {
        failed(error);
      }
      break;
    case 'connected':
    case 'refused':
    case 'answered':
      asked.get(message.id)?.(message);
      asked.delete(message.id);
      break;
    case 'taken': {
      const connection = carried.get(message.id);
      if (connection) connection.taken = true;
      break;
    }
    case 'close':
      endCarried(message.id, message.code, message.reason);
      break;
    case 'stop':
      void stop(message.code, message.reason);
      break;
  }
};
