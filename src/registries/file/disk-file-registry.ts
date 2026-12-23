/** File content on the local filesystem, bucketed under one root directory. */

import { createSha256 } from '../../lib/hash/mod.ts';
import { dirname, join, normalize } from '@std/path';
import { getMimeFromBuffer, MIME_SAMPLE_BYTES } from '../../lib/media/mod.ts';
import { type Content, contentChunks } from '../content.ts';
import { ensureResource, ResourceMode, ResourceOptions } from '../types.ts';
import { DiskFileHandle } from './disk-file-handle.ts';
import { FileRegistryIf, FileStat, FileStatX } from './types.ts';

type DiskFileRegistryConfig = {
  rootPath: string;
};

/** The folder under the root where the new content of a bucketed file collects before it takes the file's place. */
const REPLACING_DIR = '.ein-replacing';
const TEMPORARY_NAME = /^\.[0-9a-f-]{36}\.tmp$/;

/** Writes all of `content` at the position of `file`. */
async function writeContent(file: Deno.FsFile, content: Content): Promise<void> {
  for await (const chunk of contentChunks(content)) {
    for (let at = 0; at < chunk.length;) at += await file.write(chunk.subarray(at));
  }
}

export class DiskFileRegistry implements FileRegistryIf {
  private initialized = false;
  constructor(private config: DiskFileRegistryConfig) {}

  /** Makes the root directory when it is missing, and removes what a stop left of content being replaced. */
  async init(): Promise<void> {
    if (this.initialized) {
      return;
    }

    await Deno.mkdir(this.config.rootPath, { recursive: true });
    await this.sweepReplacing();

    this.initialized = true;
  }

  /** Best effort: the root may be one EiN only reads. */
  private async sweepReplacing(): Promise<void> {
    const folder = join(this.config.rootPath, REPLACING_DIR);
    try {
      for await (const { name } of Deno.readDir(folder)) {
        if (TEMPORARY_NAME.test(name)) await Deno.remove(join(folder, name));
      }
    } catch {
      // None there, or not EiN's to remove.
    }
  }

  /** Releases any held resources. */
  async dispose(): Promise<void> {}

  private getAbspath(id: string): string {
    if (id.startsWith('/')) {
      return normalize(join(this.config.rootPath as string, id));
    }

    // Uses bucketed storage: {rootPath}/{id[-2:]}/{id}
    // Last 2 chars are from ULID's random suffix, giving uniform distribution
    const bucket = id.slice(-2);
    return normalize(join(this.config.rootPath as string, bucket, id));
  }

  /**
   * Creates an empty file if nothing is at its path yet, and gives a bucketed file the write bits
   * its `frozen` attr calls for (see {@link syncFrozen}). Returns true if created.
   */
  async touch(id: string, opts: ResourceOptions): Promise<boolean> {
    const abspath = this.getAbspath(id);
    let info = await Deno.lstat(abspath).catch((err) => {
      if (err instanceof Deno.errors.NotFound) return undefined;
      throw err;
    });

    const created = info === undefined;
    if (created) {
      await Deno.mkdir(dirname(abspath), { recursive: true });
      (await Deno.open(abspath, { create: true, append: true })).close();
      info = await Deno.lstat(abspath);
    }

    // A file node's attrs reach a registry as its opts.
    if (!id.startsWith('/')) {
      await this.syncFrozen(abspath, info!, (opts as { frozen?: unknown } | undefined)?.frozen === true);
    }

    return created;
  }

  /**
   * A frozen file's bytes are read-only on disk, 0444 for a file made 0644, so nothing on the host
   * changes them either: a program writing through a hard link to them, such as an album folder's.
   * Lifting the mark gives the owner's write bit back. A symlink, such as one to bytes kept outside
   * the root, is left as it is.
   */
  private async syncFrozen(abspath: string, info: Deno.FileInfo, frozen: boolean): Promise<void> {
    if (!info.isFile || info.mode === null) return;

    const mode = info.mode & 0o7777;
    const wanted = frozen ? mode & ~0o222 : mode | 0o200;
    if (wanted !== mode) {
      await Deno.chmod(abspath, wanted);
    }
  }

  /** Opens a file by id and returns a DiskFileHandle for reading/writing. */
  async open(id: string, opts: ResourceOptions, mode?: ResourceMode): Promise<DiskFileHandle> {
    await ensureResource(this, id, opts, mode);

    const abspath = this.getAbspath(id);

    const rh = new DiskFileHandle(id, opts, mode || 'r', this, abspath);
    await rh.init();

    return rh;
  }

  /**
   * Writes `content` to a temporary file and renames it over the file, keeping the file's mode and
   * owner. The temporary file of a bucketed file is in `REPLACING_DIR`, any other's beside the file.
   * The target of a symlink is what is replaced. A file with other hard links is written in place, as
   * the content comes, since a rename would leave them the old content; so is one in a folder EiN may
   * not write in, or whose owner EiN may not give a file to. One removed meanwhile stays removed.
   */
  async replace(id: string, content: Content, opts: ResourceOptions): Promise<void> {
    await this.touch(id, opts);
    const abspath = this.getAbspath(id);
    const path = await Deno.realPath(abspath);
    // A rename asks only for the folder's write bit; the file's own is asked for here.
    (await Deno.open(path, { write: true })).close();
    const info = await Deno.stat(path);
    if ((info.nlink ?? 1) === 1) {
      const bucketed = !id.startsWith('/') && !(await Deno.lstat(abspath)).isSymlink;
      const temporary = await this.makeTemporary(bucketed ? join(this.config.rootPath, REPLACING_DIR) : dirname(path), info);
      if (temporary) return await this.swap(path, temporary, content);
    }
    await this.writeInPlace(path, content);
  }

  /** An empty file in `folder` with the mode and owner `info` tells; undefined when that is not permitted. */
  private async makeTemporary(folder: string, info: Deno.FileInfo): Promise<{ path: string; file: Deno.FsFile } | undefined> {
    const path = join(folder, `.${crypto.randomUUID()}.tmp`);
    let file: Deno.FsFile | undefined;
    try {
      await Deno.mkdir(folder, { recursive: true });
      file = await Deno.open(path, { write: true, createNew: true, mode: 0o600 });
      const made = await file.stat();
      if (info.uid !== null && info.gid !== null && (made.uid !== info.uid || made.gid !== info.gid)) await Deno.chown(path, info.uid, info.gid);
      if (info.mode !== null) await Deno.chmod(path, info.mode & 0o7777);
      return { path, file };
    } catch (error) {
      if (file) {
        file.close();
        await Deno.remove(path).catch(() => {});
      }
      if (error instanceof Deno.errors.PermissionDenied) return undefined;
      throw error;
    }
  }

  /** Fills `temporary` with `content` and renames it over the file at `path`, or copies it there when a rename is not permitted. */
  private async swap(path: string, temporary: { path: string; file: Deno.FsFile }, content: Content): Promise<void> {
    try {
      try {
        await writeContent(temporary.file, content);
        await temporary.file.syncData();
      } finally {
        temporary.file.close();
      }
      await Deno.lstat(path);
      try {
        await Deno.rename(temporary.path, path);
      } catch (error) {
        if (!(error instanceof Deno.errors.PermissionDenied)) throw error;
        await Deno.chmod(temporary.path, 0o600);
        await this.writeInPlace(path, (await Deno.open(temporary.path, { read: true })).readable);
        await Deno.remove(temporary.path);
      }
    } catch (error) {
      await Deno.remove(temporary.path).catch(() => {});
      throw error;
    }
  }

  private async writeInPlace(path: string, content: Content): Promise<void> {
    const file = await Deno.open(path, { write: true, truncate: true });
    try {
      await writeContent(file, content);
    } finally {
      file.close();
    }
  }

  /** Checks whether a file with the given id exists on disk. */
  async exists(id: string): Promise<boolean> {
    const abspath = this.getAbspath(id);

    try {
      await Deno.stat(abspath);
    } catch (err) {
      if (!(err instanceof Deno.errors.NotFound)) {
        throw err;
      }

      return false;
    }

    return true;
  }

  /** Returns basic file stats (size, timestamps, permissions). */
  async stat(id: string): Promise<FileStat> {
    const abspath = this.getAbspath(id);
    const stat = await Deno.stat(abspath);

    return {
      size: stat.size,
      mtime: stat.mtime?.getTime(),
      birthtime: stat.birthtime?.getTime(),
      path: abspath,
      mode: stat.mode !== null ? stat.mode : undefined,
      uid: stat.uid !== null ? stat.uid : undefined,
      gid: stat.gid !== null ? stat.gid : undefined,
    };
  }

  /** Returns extended stats including SHA-256 hash and detected MIME type. */
  async statX(id: string): Promise<FileStatX> {
    const stat = await this.stat(id);
    const abspath = this.getAbspath(id);
    const file = await Deno.open(abspath, { read: true });
    const hasher = createSha256();
    const buffer = new Uint8Array(64 * 1024);

    let size = 0;
    let firstBytes = new Uint8Array(0);

    try {
      while (true) {
        const n = await file.read(buffer);
        if (n === null) {
          break;
        }

        const chunk = buffer.subarray(0, n);
        hasher.update(chunk);
        size += n;

        if (firstBytes.byteLength < MIME_SAMPLE_BYTES) {
          const remaining = MIME_SAMPLE_BYTES - firstBytes.byteLength;
          const slice = chunk.subarray(0, remaining);

          const tmp = new Uint8Array(firstBytes.byteLength + slice.byteLength);
          tmp.set(firstBytes);
          tmp.set(slice, firstBytes.byteLength);
          firstBytes = tmp;
        }
      }
    } finally {
      file.close();
    }

    return {
      ...stat,
      mimetype: await getMimeFromBuffer(firstBytes),
      sha256: hasher.hex(),
    };
  }

  /** Deletes a file by id and cleans up empty bucket directories. Returns true if deleted. */
  async delete(id: string): Promise<boolean> {
    const abspath = this.getAbspath(id);

    try {
      await Deno.remove(abspath);
    } catch (err) {
      if (!(err instanceof Deno.errors.NotFound)) {
        throw err;
      }

      return false;
    }

    // Clean up empty bucket directory
    if (!id.startsWith('/')) {
      const parentPath = dirname(abspath);

      try {
        // Explicitly NOT setting recursive flag here,
        // so it will fail if there are other files
        await Deno.remove(parentPath);
      } catch {
        // Bucket doesn't exist or not empty - OK
      }
    }

    return true;
  }

  /**
   * Lists the ids of bucketed files, or the names in the directory of a path id. A bucket is
   * the directory named after the last two characters of the ids it holds.
   */
  async list(id?: string): Promise<AsyncIterable<string>> {
    if (id) {
      const abspath = this.getAbspath(id);

      return (async function* () {
        for await (const item of Deno.readDir(abspath)) {
          yield item.name;
        }
      })();
    }

    const root = this.config.rootPath as string;

    return (async function* () {
      for await (const bucket of Deno.readDir(root)) {
        if (!bucket.isDirectory || bucket.name.length !== 2) continue;

        for await (const item of Deno.readDir(join(root, bucket.name))) {
          if (item.isFile && item.name.endsWith(bucket.name)) yield item.name;
        }
      }
    })();
  }

  /** Counts what {@link list} yields. */
  async count(id?: string): Promise<number> {
    let count = 0;

    for await (const _item of await this.list(id)) {
      count++;
    }

    return count;
  }
}
