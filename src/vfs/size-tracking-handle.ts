import { modeFlags, type ResourceHandleIf, type ResourceMode, type ResourceOptions, ResourceSeekMode, type ResourceStat, type WriteOptions } from '../registries/types.ts';
import { createSha256Stream, type Sha256Stream } from '../lib/hash/mod.ts';
import { MIME_SAMPLE_BYTES } from '../lib/media/mime.ts';

/** What a flush tells of the file: `final` at the close, when the handle writes no more; `unsynced` when the disk failed to take it. */
type Flushed = { size: number; sha256: string | null; head: Uint8Array | undefined; final: boolean; unsynced: boolean };

/**
 * Wraps a writable resource handle and reports the current size to `on.onFlush`
 * at each flush point (sync/writeEOF/close). Lets the VFS persist `attrs.size`
 * and emit an 'updated' event on write, so followers (tail -f) can subscribe
 * instead of polling.
 *
 * The flush is skipped only when nothing was written since the last report, not
 * when the size came out the same: an in-place overwrite of the same length
 * moves the content without moving `attrs.size`, and the node write is what
 * carries `modtime` and the 'updated' event, which a follower and any
 * mtime-keyed cache rely on.
 *
 * **`sha256` rides along with `size`**, hashed from the bytes as they go past —
 * it is a property of the content exactly as the length is, and computing it
 * here costs no read, because the writer already holds every byte. The hashing
 * itself runs on a worker thread (`createSha256Stream`), not on the thread
 * that serves every request.
 *
 * A streaming hash is only correct when the handle sees the whole file in
 * order, so it is kept **only for a write that starts from an empty file and
 * never seeks**: a truncating open, or any open of a file that was empty (an
 * SFTP client that creates with `EXCL` sends no `TRUNC`). A read-write open of
 * a non-empty file, or a seek, means the bytes on disk are not the bytes that
 * went past. Rather than leave the file with no hash, the digest is then read
 * back from the finished bytes at close (`statX`, which streams and hashes) —
 * one extra read, on the uncommon path.
 *
 * **An append to a non-empty file is not read back**, and ends with no hash.
 * It is the one blind write that is routine — a shell's `echo line >> log`, a
 * log written a line at a time — and a read-back would read the whole file to
 * add each line to it. A file that only ever grows is not what `duplicates` or
 * an ETag are for; the next truncating write hashes it again.
 *
 * Flushes on a blind write report `null`, clearing the attr until a read-back
 * replaces it, if one comes. Clearing rather than leaving the old value is
 * deliberate: a stale hash makes `duplicates` group unrelated files and makes
 * the ETag serve the wrong bytes, so if the process dies mid-write, no hash is
 * the safe thing to be left with.
 *
 * **The head of the file rides along too**, for the mimetype. A node's mimetype
 * is otherwise decided once, at creation, from a name that often says nothing
 * (`bashrc`, a `bin/` command) and a body that does not exist yet. The handle
 * keeps the first `MIME_SAMPLE_BYTES` that go past whenever they are the
 * first bytes of the file — a truncating write, or any write that started on an
 * empty file — and hands them to `onFlush` so the VFS can sniff an untyped node
 * again. An append to an existing file changes nothing about its head and
 * reports `undefined`.
 */
export class SizeTrackingHandle implements ResourceHandleIf {
  /** Bytes went through this handle since the last report. */
  #dirty: boolean;
  /**
   * Set while every byte of the file has gone past this handle in order, so the
   * running digest is the digest of what is on disk. Cleared by a seek.
   */
  #hasher: Sha256Stream | undefined;
  /** How many bytes the digest covers — i.e. where a seek must land to be a no-op. */
  #hashedBytes: number;
  /**
   * Whether this handle ever changed the file — for its whole life, unlike
   * `#dirty`, which a flush resets. It is what decides whether a blind handle
   * owes a read-back at close: an intermediate flush has already cleared the
   * attr by then, so "nothing since the last report" is not "nothing to do".
   */
  #everWrote: boolean;
  /**
   * The file's leading bytes, filled while the handle is writing from offset 0
   * without having moved. `undefined` once the bytes going past are no longer
   * known to be the head (a non-empty append, a seek).
   */
  #head: Uint8Array | undefined;
  #headLength: number;
  /** Opened to append to a non-empty file: a blind write that is never read back. */
  #appending: boolean;
  #finished = false;
  /** The sync under way, or the last one. */
  #syncing: Promise<void> | undefined;
  /** The disk did not take what was written: what is read back now may be gone later, so no hash is claimed. */
  #unsynced = false;

  constructor(
    private inner: ResourceHandleIf,
    private on: {
      onFlush: (flushed: Flushed) => Promise<void>;
      /** Once, after the last flush; not `complete` when the content may have changed after it, or the disk may lose it. */
      onClosed: (complete: boolean) => Promise<void>;
    },
    startSize: number,
  ) {
    // A truncating open already changed the content before the first write, and
    // `startSize` is read after the truncation — so without this a 'w' open that
    // writes nothing leaves the old, larger `attrs.size` behind.
    this.#dirty = modeFlags(inner.mode).truncate;
    // Writing from an empty file is what makes a streaming digest, and the
    // bytes going past, the file's own.
    const fromEmpty = modeFlags(inner.mode).truncate || startSize === 0;
    this.#hasher = fromEmpty ? createSha256Stream() : undefined;
    this.#hashedBytes = 0;
    this.#everWrote = false;
    this.#head = fromEmpty ? new Uint8Array(MIME_SAMPLE_BYTES) : undefined;
    this.#headLength = 0;
    this.#appending = modeFlags(inner.mode).append && !fromEmpty;
  }

  /** The bytes on disk are no longer the bytes that went past — stop claiming a hash. */
  #blind(): void {
    this.#hasher?.free();
    this.#hasher = undefined;
    this.#head = undefined;
  }

  /** Takes the bytes that went past; `transfer` hands their buffer to the hash (WriteOptions). */
  #feed(chunk: Uint8Array, transfer?: boolean): void {
    if (chunk.length === 0) return;
    this.#hashedBytes += chunk.length;
    // Before the hash, which may take the buffer away.
    if (this.#head && this.#headLength < MIME_SAMPLE_BYTES) {
      const take = Math.min(MIME_SAMPLE_BYTES - this.#headLength, chunk.length);
      this.#head.set(chunk.subarray(0, take), this.#headLength);
      this.#headLength += take;
    }
    this.#hasher?.update(chunk, transfer);
    this.#dirty = true;
    this.#everWrote = true;
  }

  /** The head as written so far, or `undefined` when this handle never held it. */
  #headSample(): Uint8Array | undefined {
    return this.#head && this.#everWrote ? this.#head.subarray(0, this.#headLength) : undefined;
  }

  /**
   * The running digest, or `null` without one. A digest the hashing thread
   * could not give is no digest: no attr is better than a wrong one.
   */
  async #digest(): Promise<string | null> {
    if (this.#unsynced) return null;
    return await this.#hasher?.peekHex().catch(() => null) ?? null;
  }

  private async report(size: number, final = false): Promise<void> {
    if (!this.#dirty) return;
    this.#dirty = false;
    await this.on.onFlush({ size, sha256: await this.#digest(), head: this.#headSample(), final, unsynced: this.#unsynced });
  }

  /**
   * The same report, but at a terminal flush — so a handle that could not hash
   * as it went reads the finished bytes back instead of giving up on the attr.
   *
   * Skipped entirely when the streaming digest is still good, which is the
   * common case and costs nothing, and for an append (see the class comment),
   * which reports `null` instead. It deliberately does not go through
   * `report`'s "nothing changed since the last flush" check: on this path an
   * earlier flush cleared the attr, and only the read-back can put a value back.
   */
  private async reportFinal(size: number): Promise<void> {
    if (this.#hasher || !this.#everWrote || this.#appending || this.#unsynced) return await this.report(size, true);

    let digest: string | null = null;
    try {
      // Registry-level read by id, so it sees the committed bytes and does not
      // depend on the handle still being open.
      digest = (await this.inner.statX() as { sha256?: string }).sha256 ?? null;
    } catch {
      // Unhashable (an unusual backend, a vanished file) — better no attr than
      // a wrong one.
    }
    this.#dirty = false;
    await this.on.onFlush({ size, sha256: digest, head: this.#headSample(), final: true, unsynced: false });
  }

  get id(): string {
    return this.inner.id;
  }
  get options(): ResourceOptions {
    return this.inner.options;
  }
  get closed(): boolean {
    return this.inner.closed;
  }
  get mode(): ResourceMode {
    return this.inner.mode;
  }
  get signal(): AbortSignal {
    return this.inner.signal;
  }
  get readable(): ReadableStream<Uint8Array> {
    return this.inner.readable;
  }
  /**
   * Most callers pipe into `writable` rather than calling write(), so the
   * stream has to mark the handle dirty too. Chunks are forwarded to the inner
   * stream unchanged, which keeps its own sink (and its abort behaviour).
   */
  get writable(): WritableStream<Uint8Array> {
    const writer = this.inner.writable.getWriter();

    return new WritableStream<Uint8Array>({
      write: async (chunk) => {
        await writer.write(chunk);
        this.#feed(chunk);
      },
      close: () => writer.close(),
      abort: (reason) => writer.abort(reason),
    });
  }

  init(): Promise<void> {
    return this.inner.init();
  }
  size(): Promise<number> {
    return this.inner.size();
  }
  stat(): Promise<ResourceStat> {
    return this.inner.stat();
  }
  statX(): Promise<ResourceStat> {
    return this.inner.statX();
  }
  /**
   * Writing somewhere other than where the digest is up to breaks it, and the
   * handle cannot tell a rewind-then-rewrite from a sparse skip — so a real seek
   * gives up on the running digest.
   *
   * A seek that lands exactly where the digest already ends is not a real seek.
   * That case is worth spelling out because it is *the* SFTP write path: the
   * protocol addresses every write packet by offset, so the server seeks before
   * each one. Treating those as movement would make every
   * upload blind on its first packet and pay a full re-read at close.
   */
  seek(offset: number, whence: ResourceSeekMode): Promise<number> {
    const stationary = (whence === ResourceSeekMode.Start && Number(offset) === this.#hashedBytes) ||
      (whence === ResourceSeekMode.Current && Number(offset) === 0);
    if (!stationary) this.#blind();
    return this.inner.seek(offset, whence);
  }
  read(size: number, signal?: AbortSignal): Promise<Uint8Array> {
    return this.inner.read(size, signal);
  }
  async write(data: Uint8Array, options?: WriteOptions): Promise<number> {
    const written = await this.inner.write(data);
    this.#feed(data, options?.transfer);
    return written;
  }

  async writeEOF(): Promise<void> {
    await this.#finish(() => this.inner.writeEOF());
  }

  async sync(): Promise<void> {
    this.#syncing = this.#sync();
    await this.#syncing;
  }

  async #sync(): Promise<void> {
    try {
      await this.inner.sync();
    } catch (error) {
      this.#unsynced = true;
      this.#dirty ||= this.#everWrote;
      throw error;
    }
    // A file deleted or moved on its disk meanwhile has no size to tell
    const size = await this.inner.size().catch(() => undefined);
    if (size !== undefined) await this.report(size);
  }

  async close(): Promise<void> {
    await this.#finish(() => this.inner.close());
  }

  /** Runs `close`, which closes the inner handle, and reports the final size. Only the first call reports. */
  async #finish(close: () => Promise<void>): Promise<void> {
    if (this.#finished) return await close();
    this.#finished = true;
    let complete = false;
    try {
      await this.#syncing?.catch(() => {});
      // Before the close, after which the inner handle need not know it.
      const size = await this.inner.size().catch(() => undefined);
      await close();
      if (size !== undefined) await this.reportFinal(size);
      complete = size !== undefined && !this.#unsynced;
    } finally {
      this.#hasher?.free();
      await this.on.onClosed(complete);
    }
  }
}
