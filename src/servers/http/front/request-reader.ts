/**
 * Where each HTTP/1.1 request on a connection starts and ends, from the bytes alone, so the front can
 * tell a request that connects to a socket node from the others on the same connection.
 *
 * It decides nothing else: the bytes are passed on as they came, and the server that is given them
 * reads them for itself. A connection whose requests it cannot tell apart for certain (another
 * protocol, an upgrade, a head or a body framed in a way that could be read two ways) is `opaque`
 * from there on, and all of it goes to EiN's server.
 */

/** The longest request head read here; a longer one is the server's to refuse. */
const MAX_HEAD = 64 * 1024;

/** The longest line of a chunked body read here: a chunk's size with its extensions, or a trailer. */
const MAX_LINE = 8 * 1024;

const LF = 10;
const CR = 13;

/** What a run of bytes belongs to: a new request, with whether it connects to a socket node, or the request or connection before it. */
type Piece = { bytes: Uint8Array; request?: { socketNode: boolean } };

type State =
  | { at: 'head'; held: Uint8Array }
  | { at: 'length'; left: number }
  | { at: 'size'; line: number[] }
  | { at: 'chunk'; left: number }
  | { at: 'trailer'; line: number[] }
  | { at: 'opaque' };

const NOTHING = new Uint8Array(0);

/** Where the head that `bytes` starts with ends, past its empty line; -1 while it has not come whole. */
function headEnd(bytes: Uint8Array): number {
  for (let i = bytes.indexOf(LF); i !== -1; i = bytes.indexOf(LF, i + 1)) {
    if (bytes[i + 1] === LF) return i + 2;
    if (bytes[i + 1] === CR && bytes[i + 2] === LF) return i + 3;
  }
  return -1;
}

/** What a request's head says of what follows it, and whether it connects to a socket node. */
function readHead(bytes: Uint8Array): { socketNode: boolean; next: State } {
  const opaque = { socketNode: false, next: { at: 'opaque' } as const };
  const lines = new TextDecoder('latin1').decode(bytes).split('\r\n');
  if (lines.some((line) => line.includes('\n') || line.includes('\r'))) return opaque;
  const [method, target, version] = lines[0].split(' ');
  if (version !== 'HTTP/1.1' || method === 'CONNECT') return opaque;
  let length: string | undefined;
  let encoding: string | undefined;
  let upgrade: string | undefined;
  for (const line of lines.slice(1, -2)) {
    const colon = line.indexOf(':');
    const name = line.slice(0, colon).toLowerCase();
    if (colon < 1 || !/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(name)) return opaque;
    const value = line.slice(colon + 1).trim();
    if (name === 'content-length') {
      if (length !== undefined || !/^\d{1,15}$/.test(value)) return opaque;
      length = value;
    } else if (name === 'transfer-encoding') {
      if (encoding !== undefined || value.toLowerCase() !== 'chunked') return opaque;
      encoding = value;
    } else if (name === 'upgrade') {
      upgrade = value.toLowerCase();
    }
  }
  if (length !== undefined && encoding !== undefined) return opaque;
  if (upgrade !== undefined) {
    const query = target.indexOf('?');
    const socketNode = method === 'GET' && upgrade === 'websocket' && length === undefined && encoding === undefined && target.startsWith('/file/') &&
      query !== -1 && new URLSearchParams(target.slice(query)).get('mode') === 'rw';
    return { socketNode, next: { at: 'opaque' } };
  }
  if (encoding !== undefined) return { socketNode: false, next: { at: 'size', line: [] } };
  if (length !== undefined && Number(length) > 0) return { socketNode: false, next: { at: 'length', left: Number(length) } };
  return { socketNode: false, next: { at: 'head', held: NOTHING } };
}

export class RequestReader {
  #state: State = { at: 'head', held: NOTHING };

  /**
   * The next bytes the client sent, as the pieces they make: a head is held until it is whole, so
   * what is answered may be less than came, and never holds bytes of two requests in one piece. A
   * piece may be a view of `chunk`.
   */
  read(chunk: Uint8Array): Piece[] {
    const pieces: Piece[] = [];
    let from = 0;
    const take = (count: number) => {
      const until = Math.min(chunk.length, from + count);
      if (until > from) pieces.push({ bytes: chunk.subarray(from, until) });
      const taken = until - from;
      from = until;
      return taken;
    };
    while (from < chunk.length) {
      const state = this.#state;
      switch (state.at) {
        case 'opaque':
          take(chunk.length);
          break;
        case 'length':
          state.left -= take(state.left);
          if (state.left === 0) this.#state = { at: 'head', held: NOTHING };
          break;
        case 'chunk':
          state.left -= take(state.left);
          if (state.left === 0) this.#state = { at: 'size', line: [] };
          break;
        case 'size':
        case 'trailer': {
          const byte = chunk[from];
          take(1);
          if (byte !== LF) {
            state.line.push(byte);
            if (state.line.length > MAX_LINE) this.#state = { at: 'opaque' };
            break;
          }
          const line = new TextDecoder('latin1').decode(new Uint8Array(state.line));
          if (!line.endsWith('\r')) this.#state = { at: 'opaque' };
          else if (state.at === 'trailer') this.#state = line === '\r' ? { at: 'head', held: NOTHING } : { at: 'trailer', line: [] };
          else {
            const size = /^([0-9a-fA-F]{1,12})[ \t]*(;.*)?\r$/.exec(line)?.[1];
            if (size === undefined) this.#state = { at: 'opaque' };
            // A chunk's bytes are followed by a line end of their own.
            else this.#state = parseInt(size, 16) === 0 ? { at: 'trailer', line: [] } : { at: 'chunk', left: parseInt(size, 16) + 2 };
          }
          break;
        }
        case 'head': {
          const before = state.held.length;
          const held = new Uint8Array(before + chunk.length - from);
          held.set(state.held);
          held.set(chunk.subarray(from), before);
          const end = headEnd(held);
          if (end === -1 && held.length <= MAX_HEAD) {
            state.held = held;
            return pieces;
          }
          if (end === -1) {
            this.#state = { at: 'opaque' };
            pieces.push({ bytes: held, request: { socketNode: false } });
            return pieces;
          }
          const bytes = held.subarray(0, end);
          const { socketNode, next } = readHead(bytes);
          this.#state = next;
          pieces.push({ bytes, request: { socketNode } });
          from += end - before;
          break;
        }
      }
    }
    return pieces;
  }

  /** What of a head came before the client stopped sending in the middle of it. */
  rest(): Uint8Array {
    return this.#state.at === 'head' ? this.#state.held : NOTHING;
  }
}
