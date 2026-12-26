import type { Notification, Pool, PoolClient } from 'pg';
import { createLogger } from '../../managers/logger/mod.ts';

const logger = createLogger('pg-listener');

/** How long after a lost connection, or a failed try, the next one is made. */
const RETRY_MS = 1_000;

type PgListenerConfig = {
  /** Pool the connection is taken from, and held out of until `close`. */
  pool: Pool;
  channels: string[];
  onNotification: (channel: string, payload: string | undefined) => void;
  /** Listening, for the first time or again. What was notified before it was missed. */
  onOpen?: () => void;
  /** The connection was lost: nothing is heard until `onOpen`. */
  onLost?: () => void;
};

/**
 * One connection that listens on PostgreSQL's notification channels, opened by the first `ready`
 * and from then on opened again whenever it is lost, until `close`.
 */
export class PgListener {
  private conn?: PoolClient;
  private opening?: Promise<void>;
  private retry?: ReturnType<typeof setTimeout>;
  private closed = false;

  constructor(private readonly config: PgListenerConfig) {}

  /** Resolves once listening; rejects when this try to connect fails, and others follow by themselves. */
  ready(): Promise<void> {
    this.opening ??= this.open().catch((err) => {
      this.opening = undefined;
      this.retryLater();
      throw err;
    });
    return this.opening;
  }

  /** Give the connection back and stop listening, for good. */
  close(): void {
    this.closed = true;
    clearTimeout(this.retry);
    const conn = this.conn;
    this.conn = undefined;
    this.opening = undefined;
    // Ended rather than pooled: another user of the pool must not get a connection that listens.
    conn?.removeAllListeners('notification');
    conn?.release(true);
  }

  private async open(): Promise<void> {
    if (this.closed) throw new Error('listener closed');
    const conn = await this.config.pool.connect();

    let lost = false;
    conn.on('error', () => {
      lost = true;
      if (this.conn !== conn) return;
      this.conn = undefined;
      this.opening = undefined;
      conn.release(true);
      this.config.onLost?.();
      this.retryLater();
    });
    conn.on('notification', (msg: Notification) => this.config.onNotification(msg.channel, msg.payload));

    try {
      for (const channel of this.config.channels) await conn.query(`LISTEN ${channel}`);
      if (lost) throw new Error('connection lost');
      if (this.closed) throw new Error('listener closed');
    } catch (err) {
      conn.removeAllListeners('notification');
      conn.release(true);
      throw err;
    }
    this.conn = conn;
    this.config.onOpen?.();
  }

  private retryLater(): void {
    if (this.closed) return;
    clearTimeout(this.retry);
    this.retry = setTimeout(() => {
      this.ready().then(
        () => logger.info('listening again', { channels: this.config.channels }),
        () => {},
      );
    }, RETRY_MS);
  }
}
