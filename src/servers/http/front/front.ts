/**
 * The HTTP front as EiN's own thread has it: starts its worker (`front-worker.ts`), which owns the
 * HTTP port, tells it who may connect to which socket node, and knows whose requests each of its
 * connections to EiN's server carries.
 */

import type { SocketConnection } from '../../../registries/socket/types.ts';
import { createLogger } from '../../../managers/logger/mod.ts';
import type { ServerSocket } from '../ws/open-sockets.ts';
import type { ClientAddress, FromFront, ToFront } from './messages.ts';

const logger = createLogger('http-front');

/** How long a request waits for the front to say whose it is, which it says as it connects. */
const CLIENT_MS = 5000;

/** How long the front may take to end after it was told to. */
const END_MS = 5000;

type FrontOptions = {
  hostname: string;
  port: number;
  /** Aborts as the server stops: the front then listens no more, and closes its sockets with 1001. */
  signal: AbortSignal;
  /**
   * Connect `socket`, whose request is `req` from `remoteAddr`, to the socket node it names, its
   * messages going over `port`; or why not, as the socket's close frame or as an answer instead of it.
   */
  connect(
    req: Request,
    remoteAddr: Deno.NetAddr,
    port: MessagePort,
    socket: ServerSocket,
  ): Promise<SocketConnection | { code: number; reason: string } | Response>;
};

type Front = {
  /** Listen, and pass requests on to EiN's server at the loopback port `server`; answers where it listens. */
  listen(server: number): Promise<Deno.NetAddr>;
  /** The client whose requests come from the front at `from`, or nothing for a connection that is not the front's. */
  clientOf(from: Deno.Addr): Promise<Deno.NetAddr | undefined>;
  /** Rejects when the front fails; `ended` then closes what it still carries. */
  failed: Promise<never>;
  /** Settles once the front has ended its connections and its worker is gone. */
  ended(): Promise<void>;
};

const netAddr = ({ hostname, port }: ClientAddress): Deno.NetAddr => ({ transport: 'tcp', hostname, port });

export function startFront({ hostname, port, signal, connect }: FrontOptions): Front {
  const worker = new Worker(new URL('./front-worker.ts', import.meta.url), { type: 'module' });
  const tell = (message: ToFront, transfer: Transferable[] = []) => worker.postMessage(message, transfer);
  const listening = Promise.withResolvers<Deno.NetAddr>();
  const failed = Promise.withResolvers<never>();
  const stopped = Promise.withResolvers<void>();
  // Whoever waits for them hears it.
  listening.promise.catch(() => {});
  failed.promise.catch(() => {});

  const clients = new Map<number, Deno.NetAddr>();
  const awaited = new Map<number, Set<(client: Deno.NetAddr) => void>>();
  /** What hears each socket's close, by the id the front asked for its connection as. */
  const closing = new Map<number, (() => void)[]>();

  const open = async ({ id, target, headers, client }: Extract<FromFront, { type: 'connect' }>) => {
    const { port1, port2 } = new MessageChannel();
    const listeners: (() => void)[] = [];
    closing.set(id, listeners);
    let connected = false;
    /** Why the connection ended before the front was told it is made, which it hears right after. */
    let early: { code: number; reason: string } | undefined;
    const socket: ServerSocket = {
      close: (code, reason) => {
        if (!connected) early ??= { code, reason };
        else if (closing.has(id)) tell({ type: 'close', id, code, reason });
      },
      onClose: (done) => void listeners.push(done),
    };
    const refuse = () => {
      closing.delete(id);
      port1.close();
      port2.close();
    };
    try {
      const sent = new Headers(headers);
      const req = new Request(new URL(target, `http://${sent.get('host') || 'localhost'}`), { headers: sent });
      const answer = await connect(req, netAddr(client), port1, socket);
      if (answer instanceof Response) {
        refuse();
        tell({ type: 'answered', id, status: answer.status, headers: [...answer.headers], body: await answer.text() });
      } else if ('code' in answer) {
        refuse();
        tell({ type: 'refused', id, code: answer.code, reason: answer.reason });
      } else {
        tell({ type: 'connected', id, port: port2 }, [port2]);
        connected = true;
        if (early) tell({ type: 'close', id, ...early });
        void answer.taken.then(() => closing.has(id) && tell({ type: 'taken', id }));
      }
    } catch (error) {
      logger.error('a connection to a socket node failed', { error, target: target.split('?')[0] });
      refuse();
      tell({ type: 'answered', id, status: 500, headers: [], body: 'Internal Server Error' });
    }
  };

  worker.onmessage = ({ data: message }: MessageEvent<FromFront>) => {
    switch (message.type) {
      case 'listening':
        listening.resolve(netAddr(message));
        break;
      case 'failed':
        listening.reject(new Error(message.error));
        failed.reject(new Error(`the HTTP front failed: ${message.error}`));
        break;
      case 'carries': {
        const client = netAddr(message.client);
        clients.set(message.port, client);
        awaited.get(message.port)?.forEach((resolve) => resolve(client));
        break;
      }
      case 'carried':
        clients.delete(message.port);
        break;
      case 'connect':
        void open(message);
        break;
      case 'closed': {
        const listeners = closing.get(message.id);
        closing.delete(message.id);
        // Its last messages come over its port, whose `onmessage` may have taken one and not given it yet.
        setTimeout(() => listeners?.forEach((done) => done()), 0);
        break;
      }
      case 'stopped':
        stopped.resolve();
        break;
    }
  };
  worker.onerror = (event) => {
    event.preventDefault();
    const error = new Error(`the HTTP front failed: ${event.message}`);
    listening.reject(error);
    failed.reject(error);
    stopped.resolve();
    // Its sockets went with it.
    for (const id of [...closing.keys()]) {
      const listeners = closing.get(id);
      closing.delete(id);
      listeners?.forEach((done) => done());
    }
  };

  let told = false;
  const stop = () => {
    if (told) return;
    told = true;
    tell({ type: 'stop', code: 1001, reason: 'server stopping' });
  };
  signal.addEventListener('abort', stop, { once: true });

  return {
    listen(server) {
      tell({ type: 'listen', hostname, port, server });
      return listening.promise;
    },
    async clientOf(from) {
      if (from.transport !== 'tcp') return undefined;
      const known = clients.get(from.port);
      if (known) return known;
      // The request can overtake the front's word on it, which comes another way.
      return await new Promise((resolve) => {
        const waiting = awaited.get(from.port) ?? new Set();
        awaited.set(from.port, waiting);
        const settle = (client?: Deno.NetAddr) => {
          clearTimeout(timer);
          waiting.delete(settle);
          if (waiting.size === 0 && awaited.get(from.port) === waiting) awaited.delete(from.port);
          resolve(client);
        };
        const timer = setTimeout(settle, CLIENT_MS);
        waiting.add(settle);
      });
    },
    failed: failed.promise,
    async ended() {
      signal.removeEventListener('abort', stop);
      stop();
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([stopped.promise, new Promise<void>((resolve) => timer = setTimeout(resolve, END_MS))]);
      clearTimeout(timer);
      worker.terminate();
    },
  };
}
