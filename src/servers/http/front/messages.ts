/** What the HTTP front's worker and the thread EiN runs in tell each other. */

/** The other end of a client's connection. */
export type ClientAddress = { hostname: string; port: number };

export type ToFront =
  /** Listen at `hostname` and `port` (0 for a free one), and pass what is not the front's own to `server`, a port of this host's loopback. */
  | { type: 'listen'; hostname: string; port: number; server: number }
  /** The connection asked for as `id` is made: its messages come and go over `port`. */
  | { type: 'connected'; id: number; port: MessagePort }
  /** It is not: the socket opens only to close with why. */
  | { type: 'refused'; id: number; code: number; reason: string }
  /** It is not, and the request is answered instead of upgraded. */
  | { type: 'answered'; id: number; status: number; headers: [string, string][]; body: string }
  /** The connection's listener took it. */
  | { type: 'taken'; id: number }
  /** The connection ended: close its socket. */
  | { type: 'close'; id: number; code: number; reason: string }
  /** Listen no more and close every socket node's socket; `stopped` once every connection is over. */
  | { type: 'stop'; code: number; reason: string };

export type FromFront =
  | { type: 'listening'; hostname: string; port: number }
  /** The front does not listen, and why. */
  | { type: 'failed'; error: string }
  /** The connection to EiN's server from the loopback's port `port` carries `client`'s requests. */
  | { type: 'carries'; port: number; client: ClientAddress }
  | { type: 'carried'; port: number }
  /** A request connects to a socket node: may it, and to what. */
  | { type: 'connect'; id: number; target: string; headers: [string, string][]; client: ClientAddress }
  /** The socket of the connection `id` closed. */
  | { type: 'closed'; id: number }
  | { type: 'stopped' };
