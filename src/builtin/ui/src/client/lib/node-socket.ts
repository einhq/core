import { encodeVfsPath } from './file-url.ts';

/** How a node's socket opens it: `r` reads a stream, `w` writes it, `rw` connects to a socket node. */
export type NodeSocketMode = 'r' | 'w' | 'rw';

export type NodeSocketOptions = {
  /** A file ticket to read with in place of the session (`?ticket=`). */
  ticket?: string;
};

/** The `ws:` or `wss:` URL of the node at `path`'s socket, on the page's own host. */
export function nodeSocketUrl(path: string, mode: NodeSocketMode, options: NodeSocketOptions = {}, page: Pick<Location, 'protocol' | 'host'> = globalThis.location): string {
  const query = new URLSearchParams({ mode });
  if (options.ticket !== undefined) query.set('ticket', options.ticket);
  const protocol = page.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${page.host}/file${encodeVfsPath(path)}?${query}`;
}

/**
 * A WebSocket on the node at `path`, binary, its messages as `ArrayBuffer`s. Of a stream, `w` makes
 * the socket its writer, each message sent one write, and `r` gives each write as one message. Of a
 * socket node, `rw` is a connection to its listener, each message sent one message to it and each
 * message from it one message. The close code says why it ended (`NODE_SOCKET_CLOSE`).
 */
export function openNodeSocket(path: string, mode: NodeSocketMode, options: NodeSocketOptions = {}): WebSocket {
  const socket = new WebSocket(nodeSocketUrl(path, mode, options));
  socket.binaryType = 'arraybuffer';
  return socket;
}
