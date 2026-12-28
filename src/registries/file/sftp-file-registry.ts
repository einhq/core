/**
 * File content on an SFTP server, for an `sftp` mount. Resources are named by
 * their path within the mount (the store is path-addressed).
 *
 * New content for a file is written to a temporary file beside it and renamed over it, where the
 * server offers OpenSSH's `posix-rename`. The protocol tells nothing of a file's other hard links on
 * the server: they keep the old content.
 *
 * A handle reads ahead, further the longer it is read on from one place, and keeps several writes in
 * flight, so streaming a file is not one network round trip per chunk. `stat` gives no local `path`, so an
 * external tool is handed a staged copy.
 */

import * as posix from '@std/path/posix';
import { OPEN_MODE, type SFTP, STATUS_CODE } from 'ssh2';
import { createSha256 } from '../../lib/hash/mod.ts';
import { getMimeFromBuffer, MIME_SAMPLE_BYTES } from '../../lib/media/mod.ts';
import { canPosixRename, type SftpConnection, sftpKind, sftpReadable, sftpTimeMs, sftpWritable } from '../../lib/ssh/mod.ts';
import { type Content, contentChunks } from '../content.ts';
import { AbstractResourceHandle, ensureResource, RegistryIf, ResourceHandleIf, ResourceMode, ResourceOptions, ResourceSeekMode } from '../types.ts';
import { isTemporaryName, temporaryName } from './replacing-folder.ts';
import { FileRegistryIf, FileStat, FileStatX } from './types.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const WRITES_IN_FLIGHT = 16;
const READ_CHUNK = 64 * 1024;
/** The most chunks asked for ahead of what is read. */
const READ_AHEAD = 16;
/** A read no more than this far from the others belongs with them: a mount's kernel reads ahead slightly out of order. */
const NEARBY = 4 * READ_CHUNK;

/**
 * Bytes asked of the server, from `start` until `end`; the answer may hold fewer. Those before `unread`
 * were read: read again, the file may hold something else, so they are asked for again.
 */
type Block = { start: number; unread: number; end: number; data: Promise<Uint8Array> };

function isNotFound(error: unknown): boolean {
  return statusOf(error) === STATUS_CODE.NO_SUCH_FILE;
}

/** The status the server answered a request with; undefined for an error that is not its answer, such as a lost connection. */
function statusOf(error: unknown): number | undefined {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === 'number' ? code : undefined;
}

class SftpFileHandle extends AbstractResourceHandle<ResourceOptions, FileStat, FileStatX> implements ResourceHandleIf<ResourceOptions, FileStat, FileStatX> {
  private handle?: Uint8Array;
  /** What was asked for and not yet read, in the file's order. */
  private blocks: Block[] = [];
  /** Where the next block starts when reading goes on. */
  private next = 0;
  /** The chunks to have asked for ahead. */
  private ahead = 1;
  private pending = new Set<Promise<void>>();
  private failure: unknown;

  constructor(
    id: string,
    options: ResourceOptions,
    mode: ResourceMode,
    registry: RegistryIf<ResourceOptions, FileStat, FileStatX>,
    private conn: SftpConnection,
  ) {
    super(id, options, mode, registry);
  }

  override async init(): Promise<void> {
    const sftp = await this.conn.get();
    // ssh2 takes the same r/w/a/r+/w+/a+ strings as ResourceMode
    this.handle = await sftp.open(this.conn.remote(this.id), this.mode);
    this.conn.invalidate(this.id);
    if (this.mode.startsWith('a')) this._position = await this.size();
  }

  override assertNotClosed(): void {
    super.assertNotClosed();
    if (!this.handle) throw new Error('handle is not initialized');
  }

  /** Wait for writes in flight; rethrow the first that failed */
  private async settle(limit = 0): Promise<void> {
    while (this.pending.size > limit) await Promise.race(this.pending);
    if (this.failure) {
      const failure = this.failure;
      this.failure = undefined;
      throw failure;
    }
  }

  private ask(sftp: SFTP, start: number, end: number): Block {
    const buffer = new Uint8Array(end - start);
    const data = sftp.read(this.handle!, buffer, 0, buffer.length, start).then((n) => buffer.subarray(0, n));
    data.catch(() => {}); // surfaced by the read that needs it
    return { start, unread: start, end, data };
  }

  /** The block that holds `at`, asked for now unless it was. */
  private blockAt(sftp: SFTP, at: number): Block {
    let block = this.blocks.find(({ unread, end }) => unread <= at && at < end);
    if (!block && (this.blocks.length === 0 || at < this.next || at >= this.next + NEARBY)) {
      // Another place in the file. What was asked for there comes all the same, so little is asked for here at first.
      if (at !== this.next) this.ahead = 1;
      this.blocks = [];
      this.next = at;
    }
    while (!block) {
      const asked = this.ask(sftp, this.next, this.next + READ_CHUNK);
      this.blocks.push(asked);
      this.next = asked.end;
      if (at < asked.end) block = asked;
    }
    return block;
  }

  override async size(): Promise<number> {
    this.assertNotClosed();
    await this.settle();
    const sftp = await this.conn.get();
    return Number((await sftp.fstat(this.handle!)).size ?? 0);
  }

  override async seek(offset: number, whence: ResourceSeekMode): Promise<number> {
    this.assertNotClosed();
    const base = whence === ResourceSeekMode.Start ? 0 : whence === ResourceSeekMode.Current ? this._position : await this.size();
    const target = Math.max(0, base + offset);
    this._position = target;
    return target;
  }

  /** Up to `size` bytes from the current position; empty at EOF */
  async read(size: number, _signal?: AbortSignal): Promise<Uint8Array> {
    this.assertNotClosed();
    this.assertCanRead();
    await this.settle();

    const sftp = await this.conn.get();
    const at = this._position;
    const block = this.blockAt(sftp, at);
    this.blocks = this.blocks.filter((held) => held === block || held.end > at - NEARBY);
    while (this.next < block.end + this.ahead * READ_CHUNK) {
      const asked = this.ask(sftp, this.next, this.next + READ_CHUNK);
      this.blocks.push(asked);
      this.next = asked.end;
    }

    let answer: Uint8Array;
    try {
      answer = await block.data;
    } catch (error) {
      this.blocks = [];
      throw error;
    }
    if (answer.length === 0) {
      this.blocks = [];
      return answer;
    }
    if (at >= block.start + answer.length) {
      // A server may answer with fewer bytes than asked for before the end too: the rest is asked for again.
      this.blocks = this.blocks.map((held) => held === block ? this.ask(sftp, block.start + answer.length, block.end) : held);
      return await this.read(size);
    }

    const out = answer.subarray(at - block.start, at - block.start + size);
    this._position += out.length;
    block.unread = this._position;
    if (block.unread === block.end) {
      this.blocks = this.blocks.filter((held) => held !== block);
      this.ahead = Math.min(this.ahead * 2, READ_AHEAD);
    }
    return out;
  }

  /** Queue a write at the current position; errors surface on a later call */
  async write(data: Uint8Array): Promise<number> {
    this.assertNotClosed();
    this.assertCanWrite();
    this.blocks = [];
    await this.settle(WRITES_IN_FLIGHT - 1);

    const sftp = await this.conn.get();
    const copy = data.slice();
    const done: Promise<void> = sftp.write(this.handle!, copy, 0, copy.length, this._position)
      .catch((err) => {
        this.failure ??= err;
      })
      .finally(() => this.pending.delete(done));
    this.pending.add(done);
    this._position += copy.length;
    return copy.length;
  }

  override async sync(): Promise<void> {
    this.assertNotClosed();
    await this.settle();
  }

  override async close(): Promise<void> {
    if (this._closed) return;
    let failure: unknown;
    try {
      await this.settle();
    } catch (err) {
      failure = err;
    }
    this.blocks = [];
    await super.close();

    if (this.handle) {
      const handle = this.handle;
      this.handle = undefined;
      try {
        const sftp = await this.conn.get();
        await sftp.close(handle);
      } catch {
        // the connection went away; the server dropped the handle with it
      }
    }
    this.conn.invalidate(this.id);
    if (failure) throw failure;
  }
}

export class SftpFileRegistry implements FileRegistryIf {
  /** Remote folders looked through for what a stop left. */
  private cleared = new Set<string>();

  constructor(private conn: SftpConnection) {}

  async init(): Promise<void> {}

  /** The store owns the connection and ends it */
  async dispose(): Promise<void> {}

  async touch(id: string, _opts: ResourceOptions): Promise<boolean> {
    if (await this.exists(id)) return false;
    const sftp = await this.conn.get();
    await sftp.close(await sftp.open(this.conn.remote(id), 'a'));
    this.conn.invalidate(id);
    return true;
  }

  async open(id: string, opts: ResourceOptions, mode?: ResourceMode): Promise<SftpFileHandle> {
    await ensureResource(this, id, opts, mode);
    const handle = new SftpFileHandle(id, opts, mode || 'r', this, this.conn);
    await handle.init();
    return handle;
  }

  /**
   * Writes `content` to a temporary file beside the file, with its mode and owner, and renames it over
   * the file. A symlink, a file in a folder the user may not write in or whose owner the user may not
   * give a file to, and any on a server without `posix-rename`, is emptied and written as the content
   * comes. A file removed meanwhile stays removed.
   */
  async replace(id: string, content: Content, opts: ResourceOptions): Promise<void> {
    await this.touch(id, opts);
    const sftp = await this.conn.get();
    const temporary = canPosixRename(sftp) ? await this.makeTemporary(sftp, id) : undefined;
    if (!temporary) return await this.writeInPlace(id, content, opts);

    const { path, handle } = temporary;
    try {
      const writer = sftpWritable(sftp, handle).getWriter();
      try {
        for await (const chunk of contentChunks(content)) await writer.write(chunk);
        await writer.close();
      } catch (error) {
        await writer.abort().catch(() => {});
        throw error;
      } finally {
        await sftp.close(handle).catch(() => {});
      }
      await sftp.lstat(this.conn.remote(id));
      await sftp.posixRename(path, this.conn.remote(id));
    } catch (error) {
      await this.remove(path);
      throw error;
    } finally {
      this.conn.invalidate(id);
    }
  }

  private async writeInPlace(id: string, content: Content, opts: ResourceOptions): Promise<void> {
    const handle = await this.open(id, opts, 'w');
    try {
      for await (const chunk of contentChunks(content)) await handle.write(chunk);
    } finally {
      await handle.close();
    }
  }

  /**
   * An empty file beside the one `id` names, with its mode and owner, and its handle; undefined when it
   * cannot take that one's place.
   * @throws when the user may not write the file, which a rename does not ask for
   */
  private async makeTemporary(sftp: SFTP, id: string): Promise<{ path: string; handle: Uint8Array } | undefined> {
    const remote = this.conn.remote(id);
    const attrs = await sftp.lstat(remote);
    if (sftpKind(attrs) !== 'file') return undefined;
    await sftp.close(await sftp.open(remote, OPEN_MODE.WRITE));

    const path = posix.join(posix.dirname(remote), temporaryName());
    let handle: Uint8Array;
    try {
      handle = await sftp.open(path, 'wx', { mode: 0o600 });
    } catch (error) {
      if (statusOf(error) === STATUS_CODE.PERMISSION_DENIED) return undefined;
      throw error;
    }
    try {
      const made = await sftp.fstat(handle);
      if (made.uid !== attrs.uid || made.gid !== attrs.gid) await sftp.fsetstat(handle, { uid: attrs.uid, gid: attrs.gid });
      if (attrs.mode !== undefined) await sftp.fsetstat(handle, { mode: attrs.mode & 0o7777 });
      await this.clearLeftovers(sftp, posix.dirname(path), sftpTimeMs(made.mtime));
      return { path, handle };
    } catch (error) {
      await sftp.close(handle).catch(() => {});
      await this.remove(path);
      if (statusOf(error) !== undefined) return undefined;
      throw error;
    }
  }

  /**
   * Removes the temporary files a stop left in a remote folder, the first time a file in it is
   * replaced: those a day old by `now`, the server's own clock, as another EiN may be writing one.
   */
  private async clearLeftovers(sftp: SFTP, folder: string, now: number | undefined): Promise<void> {
    if (now === undefined || this.cleared.has(folder)) return;
    this.cleared.add(folder);
    const entries = await sftp.readdir(folder).catch(() => []);
    for (const { filename, attrs } of entries) {
      if (isTemporaryName(filename) && now - (sftpTimeMs(attrs.mtime) ?? now) > DAY_MS) await this.remove(posix.join(folder, filename));
    }
  }

  /** Removes a remote file, by a new connection when the last is lost; a failure leaves it. */
  private async remove(remote: string): Promise<void> {
    await this.conn.get().then((sftp) => sftp.unlink(remote)).catch(() => {});
  }

  async exists(id: string): Promise<boolean> {
    try {
      await (await this.conn.get()).lstat(this.conn.remote(id));
      return true;
    } catch (error) {
      if (isNotFound(error)) return false;
      throw error;
    }
  }

  async stat(id: string): Promise<FileStat> {
    const attrs = await (await this.conn.get()).stat(this.conn.remote(id));
    return {
      size: Number(attrs.size ?? 0),
      mtime: sftpTimeMs(attrs.mtime),
      mode: attrs.mode,
    };
  }

  async statX(id: string): Promise<FileStatX> {
    const stat = await this.stat(id);
    const sftp = await this.conn.get();
    const handle = await sftp.open(this.conn.remote(id), 'r');
    const hasher = createSha256();
    let head = new Uint8Array(0);

    try {
      for await (const chunk of sftpReadable(sftp, handle)) {
        hasher.update(chunk);
        if (head.length < MIME_SAMPLE_BYTES) {
          const more = chunk.subarray(0, MIME_SAMPLE_BYTES - head.length);
          const next = new Uint8Array(head.length + more.length);
          next.set(head);
          next.set(more, head.length);
          head = next;
        }
      }
    } finally {
      await sftp.close(handle).catch(() => {});
    }

    return { ...stat, mimetype: await getMimeFromBuffer(head), sha256: hasher.hex() };
  }

  /** The store's deleteNode usually removed it already; that is not an error */
  async delete(id: string): Promise<boolean> {
    try {
      await (await this.conn.get()).unlink(this.conn.remote(id));
      this.conn.invalidate(id);
      return true;
    } catch (error) {
      if (isNotFound(error)) return false;
      throw error;
    }
  }

  async list(id?: string): Promise<AsyncIterable<string>> {
    const entries = await (await this.conn.get()).readdir(this.conn.remote(id ?? '/'));
    return (async function* () {
      for (const entry of entries) yield entry.filename;
    })();
  }

  async count(id?: string): Promise<number> {
    return (await (await this.conn.get()).readdir(this.conn.remote(id ?? '/'))).length;
  }
}
