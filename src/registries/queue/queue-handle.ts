import { Deferred, deferred } from '../../lib/async/mod.ts';
import { isOutage, throughOutage } from '../../lib/pg/lost-connections.ts';
import { AbstractResourceHandle, RegistryIf, ResourceHandleIf, ResourceMode } from '../types.ts';
import { QueueEntryId, QueueIO, QueueResourceOptions, QueueStat } from './types.ts';

type Answer = 'ack' | 'nack';

/**
 * One consumer of a queue: a read takes an entry, and the next read waits until it is answered for.
 *
 * An answer waits out a backend that is away, until the handle is closed or the signal of the read
 * that took the entry is aborted. One that fails all the same is given again by the next read that
 * begins, so a consumer that reads and answers in turn is never held up by it for good.
 */
export class QueueHandle extends AbstractResourceHandle<QueueResourceOptions, QueueStat> implements ResourceHandleIf<QueueResourceOptions, QueueStat> {
  private unAckedId: QueueEntryId | undefined = undefined;
  /** The last answer given for the unacked entry, when the backend did not take it. */
  private failedAnswer: Answer | undefined = undefined;
  private ackGate: Deferred<void> | undefined = undefined;
  private readSignal: AbortSignal | undefined = undefined;
  private encoder = new TextEncoder();
  private decoder = new TextDecoder();
  private autoAck: boolean;

  constructor(
    id: string,
    options: QueueResourceOptions,
    mode: ResourceMode,
    registry: RegistryIf<QueueResourceOptions, QueueStat>,
    private io: QueueIO,
  ) {
    super(id, options, mode, registry, 1);
    this.autoAck = !mode.includes('w') && !mode.includes('a') &&
      !mode.includes('+');
  }

  /** Return the number of claimable entries in the queue (in-flight ones excluded). */
  override async size(): Promise<number> {
    const { size } = await this.registry.stat(this.id);
    return size;
  }

  /**
   * Read next entry; blocks if previous entry is unacked. Returns empty on abort/EOF. Throws when
   * the previous entry's answer failed and fails again.
   */
  async read(_size: number, signal?: AbortSignal): Promise<Uint8Array> {
    this.assertNotClosed();
    this.assertCanRead();

    if (this.unAckedId !== undefined) {
      if (signal?.aborted) {
        return new Uint8Array(0);
      }

      if (this.failedAnswer !== undefined) {
        this.readSignal = signal;
        await this.settle(this.unAckedId, this.failedAnswer);
      } else {
        await this.answered(signal);
      }

      if (this.abortController.signal.aborted || signal?.aborted) {
        return new Uint8Array(0);
      }
    }

    this.readSignal = signal;
    const entry = await this.io.read(signal);

    if (!entry) {
      return new Uint8Array(0);
    }

    // Closed while the read was in flight. `close()` has already run its
    // nack-the-in-flight-entry step, so stashing this one in `unAckedId` now
    // would leave it locked with nobody left to ack it.
    if (this.abortController.signal.aborted) {
      await this.io.nack(entry.id);
      return new Uint8Array(0);
    }

    if (this.autoAck) {
      try {
        await this.answer(entry.id, 'ack');
      } catch (err) {
        // The reader never gets this entry, so it is handed back rather than acked later.
        this.unAckedId = entry.id;
        this.failedAnswer = 'nack';
        throw err;
      }
    } else {
      this.unAckedId = entry.id;
    }

    return this.encoder.encode(JSON.stringify(entry.data) + '\n');
  }

  /** Write ack/nack responses or append new JSON entries to the queue. */
  async write(data: Uint8Array): Promise<number> {
    this.assertNotClosed();
    this.assertCanWrite();

    const text = this.decoder.decode(data).trim();
    const lines = text.split('\n').filter(Boolean);

    if (lines.length === 0) {
      return 0;
    }

    if (this.unAckedId !== undefined) {
      const result = lines.shift()!.toLowerCase();
      const id = this.unAckedId;

      if (result !== 'ack' && result !== 'nack') {
        throw Error(`expected 'ack' or 'nack'`);
      }

      await this.settle(id, result);
    }

    for (const line of lines) {
      await this.io.append(JSON.parse(line));
    }

    return lines.length;
  }

  /** Close the handle, nacking any unacknowledged entry and unblocking pending reads and answers. */
  override async close(): Promise<void> {
    if (this._closed) {
      return;
    }

    this.abortController.abort();
    this.ackGate?.resolve();
    this.ackGate = undefined;

    try {
      if (this.unAckedId !== undefined) {
        const id = this.unAckedId;
        this.unAckedId = undefined;
        await this.io.nack(id);
      }
    } finally {
      await super.close();
    }
  }

  /** Resolves once the unacked entry is answered for, the handle is closed or `signal` is aborted. */
  private async answered(signal?: AbortSignal): Promise<void> {
    const gate = this.ackGate ??= deferred();
    if (!signal) return await gate;

    const aborted = deferred<void>();
    const onAbort = () => aborted.resolve();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      await Promise.race([gate, aborted]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Answer for the unacked entry. It stays the handle's until the backend has taken the answer: when
   * that throws, a 'nack' written next still reaches this entry instead of being parsed as an append.
   */
  private async settle(id: QueueEntryId, result: Answer): Promise<void> {
    this.failedAnswer = undefined;
    try {
      await this.answer(id, result);
    } catch (err) {
      this.failedAnswer = result;
      throw err;
    }
    // Answered for meanwhile, as by `close`: what the handle holds now is another entry, or none.
    if (this.unAckedId !== id) return;
    this.unAckedId = undefined;
    this.ackGate?.resolve();
    this.ackGate = undefined;
  }

  /** Give the backend an answer, for as long as it is away and the consumer is not stopping. */
  private async answer(id: QueueEntryId, result: Answer): Promise<void> {
    const give = () => result === 'ack' ? this.io.ack(id) : this.io.nack(id);
    try {
      await give();
    } catch (err) {
      if (!isOutage(err)) throw err;
      const signals = [this.abortController.signal, this.readSignal].filter((signal) => signal !== undefined);
      await throughOutage(give, { signal: AbortSignal.any(signals) });
    }
  }
}
