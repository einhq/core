import { AbstractResourceHandle, RegistryIf, ResourceHandleIf, ResourceMode, ResourceOptions, ResourceSeekMode } from '../types.ts';
import { syncContent, syncNames } from './disk-sync.ts';
import { FileStat, FileStatX } from './types.ts';

export class DiskFileHandle extends AbstractResourceHandle<ResourceOptions, FileStat, FileStatX> implements ResourceHandleIf<ResourceOptions, FileStat, FileStatX> {
  private file: Deno.FsFile | undefined;
  /** This handle emptied a file that had content. */
  private truncated = false;
  /** ...and has written to it since. */
  private rewrote = false;

  constructor(
    id: string,
    options: ResourceOptions,
    mode: ResourceMode,
    registry: RegistryIf<ResourceOptions, FileStat, FileStatX>,
    private abspath: string,
    /** Whether the content may be lost, as what EiN can make again may: then {@link sync} does nothing. */
    private mayBeLost = false,
  ) {
    super(id, options, mode, registry);
  }

  /**
   * Opens the underlying Deno file with the appropriate mode flags.
   *
   * A truncating mode truncates only a file that has content. On ext4, a file
   * truncated to zero, even one that was empty already, has all of its new
   * data written out when it is closed, and Deno's close is synchronous: the
   * event loop would stop for seconds after a large upload into a file that
   * was created empty.
   */
  override async init(): Promise<void> {
    const { truncate, ...options } = this.modeToDenoOptions(this.mode);
    this.file = await Deno.open(this.abspath, options);
    if (truncate && (await this.file.stat()).size > 0) {
      await this.file.truncate(0);
      this.truncated = true;
    }
  }

  /** The size of the file at the handle's path, or of the one that is open when that is gone from there. */
  override async size(): Promise<number> {
    return (await this.stat()).size;
  }

  override async stat(): Promise<FileStat> {
    try {
      return await super.stat();
    } catch (error) {
      if (!this.file || !(error instanceof Deno.errors.NotFound)) throw error;
      const { size, mtime, birthtime, mode, uid, gid } = await this.file.stat();
      return { size, mtime: mtime?.getTime(), birthtime: birthtime?.getTime(), mode: mode ?? undefined, uid: uid ?? undefined, gid: gid ?? undefined };
    }
  }

  /** Throws if the handle is closed or not yet initialized. */
  override assertNotClosed(): void {
    super.assertNotClosed();

    if (!this.file) {
      throw new Error('handle is not initialized');
    }
  }

  /** Moves the file cursor to the given offset relative to whence. Returns the new position. */
  override async seek(offset: number, whence: ResourceSeekMode): Promise<number> {
    this.assertNotClosed();

    return await this.file!.seek(offset, whence as unknown as Deno.SeekMode);
  }

  /** Read up to size; waits if empty. Returns empty on EOF. */
  async read(size: number, _signal?: AbortSignal): Promise<Uint8Array> {
    this.assertNotClosed();
    this.assertCanRead();

    const out = new Uint8Array(size);
    // Deno.FsFile.read takes no signal; a disk read returns promptly anyway.
    const readBytes = await this.file!.read(out);

    if (readBytes === null) {
      return new Uint8Array(0);
    }

    if (readBytes < size) {
      return out.slice(0, readBytes);
    }

    return out;
  }

  /** Writes all of `data`: a write that takes a part of it, as on a disk about to be full, goes on with the rest. Throws if closed. */
  async write(data: Uint8Array): Promise<number> {
    this.assertNotClosed();
    this.assertCanWrite();

    let written = 0;
    while (written < data.length) {
      const taken = await this.file!.write(data.subarray(written));
      if (taken === 0) throw new Error(`the disk took ${written} of ${data.length} bytes`);
      written += taken;
    }
    if (this.truncated) this.rewrote = true;
    return written;
  }

  /**
   * Has the disk itself take what was written and the file's name, off the event loop, so that a power
   * cut leaves both. An error means that they may not be there.
   */
  override async sync(): Promise<void> {
    this.assertNotClosed();
    this.assertCanWrite();
    if (this.mayBeLost) return;

    await syncContent(this.file!);
    this.rewrote = false;
    await syncNames(this.abspath);
  }

  /**
   * Closes the file handle and releases the underlying file descriptor.
   *
   * A file this handle emptied and wrote again is synced first, off the event
   * loop, so that the close does not do that writing (see {@link init}).
   */
  override async close(): Promise<void> {
    if (this.file && this.rewrote && !this.closed) {
      this.rewrote = false;
      await this.file.syncData().catch(() => {});
    }
    await super.close();

    if (this.file) {
      try {
        this.file.close();
      } catch {
        // file descriptor may already be closed
      }
      this.file = undefined;
    }
  }

  private modeToDenoOptions(mode: string): Deno.OpenOptions {
    switch (mode) {
      case 'r':
        return { read: true };
      case 'w':
        return { write: true, create: true, truncate: true };
      case 'a':
        return { write: true, create: true, append: true };
      case 'r+':
        return { read: true, write: true, create: true };
      case 'w+':
        return { read: true, write: true, create: true, truncate: true };
      case 'a+':
        return { read: true, write: true, create: true, append: true };
      default:
        return { read: true };
    }
  }
}
