import type { Pool, PoolClient } from 'pg';
import type { Logger } from '../../managers/logger/mod.ts';

/**
 * Report the connections of `pool` that PostgreSQL ends, as at a restart or a failover.
 *
 * `node-postgres` emits `error` on the client of such a connection, and on the pool too when the
 * client was idle, and an `error` event nobody hears is thrown and ends the process. The pool hears
 * its clients only while they are idle, so each gets a listener of its own here for as long as it
 * lives. The queries under way on it fail by themselves, and the pool drops the client when it is
 * released.
 */
export const reportLostConnections = (pool: Pool, logger: Logger): void => {
  pool.on('connect', (client: PoolClient) => {
    // PostgreSQL's reason first, then that the socket closed: one loss, reported once.
    let reported = false;
    client.on('error', (err: Error) => {
      if (reported) return;
      reported = true;
      logger.warn('connection lost', { error: err.message });
    });
  });
  // Said by the client's own listener already.
  pool.on('error', () => {});
};

/** What the system says of a connection that broke or could not be made. */
const SOCKET_ERRORS = new Set(['ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN']);

/** What `node-postgres` says of one, in errors without a code. */
const DRIVER_ERRORS = /^(connection terminated|client has encountered a connection error|client was closed|timeout exceeded when trying to connect|timeout expired)/i;

/**
 * Whether `err` is PostgreSQL being away, or a connection to it lost, rather than an answer from it:
 * the same query may well succeed a moment later.
 */
export const isOutage = (err: unknown): boolean => {
  if (!(err instanceof Error)) return false;
  const code = (err as Error & { code?: unknown }).code;
  if (typeof code !== 'string') return DRIVER_ERRORS.test(err.message);
  // SQLSTATE: connection exceptions, the server shutting down or starting, too many connections.
  return SOCKET_ERRORS.has(code) || /^(08...|57P0[1-3]|53300)$/.test(code);
};

/**
 * Runs `step`, again every `retryMs` for as long as it fails for an outage; any other error is thrown.
 * Once `signal` is aborted it is tried one last time and the outage is thrown too.
 */
export const throughOutage = async <T>(step: () => Promise<T>, { retryMs = 1_000, signal }: { retryMs?: number; signal?: AbortSignal } = {}): Promise<T> => {
  for (;;) {
    const last = signal?.aborted ?? false;
    try {
      return await step();
    } catch (err) {
      if (!isOutage(err) || last) throw err;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, retryMs);
        signal?.addEventListener('abort', done, { once: true });
        if (signal?.aborted) done();
      });
    }
  }
};
