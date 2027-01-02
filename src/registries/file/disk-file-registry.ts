/** File content on the local filesystem, bucketed under one root directory. */

import { createSha256 } from '../../lib/hash/mod.ts';
import { basename, dirname, join, normalize, resolve } from '@std/path';
import { getMimeFromBuffer, MIME_SAMPLE_BYTES } from '../../lib/media/mod.ts';
import type { Content } from '../content.ts';
import { ensureResource, ResourceMode, ResourceOptions } from '../types.ts';
import { DiskFileHandle } from './disk-file-handle.ts';
import { syncFiles, syncNames } from './disk-sync.ts';
import { copied, type Replaced, ReplacingFolder, superseded, writeContent } from './replacing-folder.ts';
import { FileRegistryIf, FileStat, FileStatX, Made, Settle, WriteNote } from './types.ts';

type DiskFileRegistryConfig = {
  rootPath: string;
  /**
   * For a mounted folder of the host: the root of the store EiN runs on, null without one. New content
   * for the folder's files is kept there on the way, out of reach of whoever may write in the mount. A
   * store of EiN's own leaves this out: it keeps the content under its own root, and `init` finishes and
   * clears what a stop left there, for the mounts too.
   */
  storePath?: string | null;
  /** The content may be lost, as what EiN can make again may: a handle's `sync` then does nothing. */
  mayBeLost?: boolean;
};

/** The folder under a store's root where the new content of files collects before it takes their place. */
const REPLACING_DIR = '.ein-replacing';

/** New content that is in its file, with the note of it when one is kept. */
type Placed = { replaced?: Replaced };

export class DiskFileRegistry implements FileRegistryIf {
  private initialized = false;
  private replacing: ReplacingFolder;
  /** By id, the files `init` found with new content that is not recorded yet. */
  private finishedCopies = new Map<string, Replaced[]>();

  constructor(private config: DiskFileRegistryConfig) {
    const store = config.storePath === undefined ? config.rootPath : config.storePath;
    this.replacing = new ReplacingFolder(store === null ? undefined : join(store, REPLACING_DIR));
  }

  /** Makes the root directory when it is missing, and finishes or removes what a stop left of files being replaced. */
  async init(): Promise<void> {
    if (this.initialized) {
      return;
    }

    await Deno.mkdir(this.config.rootPath, { recursive: true });
    if (this.config.storePath === undefined) {
      for (const copy of await this.replacing.recover()) {
        const id = basename(copy.path);
        // A mount's file has no id, and what it holds is recorded nowhere
        if (copy.path !== resolve(this.getAbspath(id))) await this.replacing.settle(copy);
        else this.finishedCopies.set(id, [...this.finishedCopies.get(id) ?? [], copy]);
      }
    }

    this.initialized = true;
  }

  finished(): string[] {
    return [...this.finishedCopies.keys()];
  }

  async settleFinished(id: string): Promise<void> {
    for (const copy of this.finishedCopies.get(id) ?? []) await this.replacing.settle(copy);
    this.finishedCopies.delete(id);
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

  /** Opens a file by id and returns a DiskFileHandle for reading/writing, once no content is being copied into it. */
  async open(id: string, opts: ResourceOptions, mode?: ResourceMode): Promise<DiskFileHandle> {
    await ensureResource(this, id, opts, mode);

    const abspath = this.getAbspath(id);
    await copied(abspath);

    const rh = new DiskFileHandle(id, opts, mode || 'r', this, abspath, this.config.mayBeLost);
    await rh.init();
    if (mode?.startsWith('w')) await superseded(abspath);

    return rh;
  }

  /**
   * Writes `content` to a temporary file and renames it over the file, keeping the file's mode and
   * owner. The temporary file of a bucketed file is in `REPLACING_DIR`, any other's beside the file.
   * The target of a symlink is what is replaced. A file with other hard links has the content copied
   * into it, since a rename would leave them the old content; so has one in a folder EiN may not
   * write in, or whose owner EiN may not give a file to. The copy is made from content held whole, once the
   * file has room for it, and one that a stop or an error cuts short is finished by `init`; without a store to
   * hold it in, it is written as it comes. A file removed meanwhile stays removed. The new content is on the
   * disk itself when this returns, and its name once {@link syncName} has been called.
   * @returns for a bucketed file, what to call once its new content is recorded: a note of it is on the
   * disk before the content is in place, and stays until then
   */
  async replace(id: string, content: Content, opts: ResourceOptions): Promise<Settle | void> {
    await this.touch(id, opts);
    const abspath = this.getAbspath(id);
    const path = await Deno.realPath(abspath);
    // A rename asks only for the folder's write bit; the file's own is asked for here.
    (await Deno.open(path, { write: true })).close();
    const info = await Deno.stat(path);
    const byId = !id.startsWith('/');
    let placed: Placed | undefined;
    if ((info.nlink ?? 1) === 1) {
      const bucketed = byId && !(await Deno.lstat(abspath)).isSymlink;
      const folder = bucketed && this.replacing.path !== undefined ? this.replacing.path : dirname(path);
      placed = await this.replacing.withTemporary(folder, (temporary) => this.swap(abspath, path, temporary, info, content, byId));
      if (placed) await superseded(abspath);
    }
    const { replaced } = placed ?? await this.copyInto(abspath, content);
    if (!replaced) return;
    const settle = () => this.replacing.settle(replaced);
    if (byId) return settle;
    // What a mount's file holds is recorded nowhere
    await settle();
  }

  async syncName(id: string): Promise<void> {
    if (this.config.mayBeLost) return;
    const path = await Deno.realPath(this.getAbspath(id)).catch((error) => {
      if (error instanceof Deno.errors.NotFound) return undefined;
      throw error;
    });
    if (path !== undefined) await syncNames(path);
  }

  async syncMade(made: Made[]): Promise<void> {
    if (this.config.mayBeLost) return;
    await syncFiles(made.filter(({ isFile }) => isFile).map(({ id }) => this.getAbspath(id)));
    await syncNames(...made.map(({ id }) => this.getAbspath(id)));
  }

  async noteWrite(id: string, opts: ResourceOptions): Promise<WriteNote | void> {
    // What a mount's file holds is recorded nowhere
    if (id.startsWith('/')) return;
    await ensureResource(this, id, opts, 'w');
    const noted = await this.replacing.noteOpen(this.getAbspath(id));
    if (noted) return { settle: () => this.replacing.settle(noted) };
  }

  /** An empty file at `path` with the mode and owner `info` tells; undefined when that is not permitted. */
  private async makeTemporary(path: string, info: Deno.FileInfo): Promise<Deno.FsFile | undefined> {
    let file: Deno.FsFile | undefined;
    try {
      await Deno.mkdir(dirname(path), { recursive: true });
      file = await Deno.open(path, { write: true, createNew: true, mode: 0o600 });
      const made = await file.stat();
      if (info.uid !== null && info.gid !== null && (made.uid !== info.uid || made.gid !== info.gid)) await Deno.chown(path, info.uid, info.gid);
      if (info.mode !== null) await Deno.chmod(path, info.mode & 0o7777);
      return file;
    } catch (error) {
      file?.close();
      if (error instanceof Deno.errors.PermissionDenied) return undefined;
      throw error;
    }
  }

  /**
   * Fills a file at `temporary` with `content` and renames it over the one at `path`, which is `abspath`
   * with its symlinks followed, or copies it there when a rename is not permitted. With `noted`, a note
   * of it is made first.
   * @returns undefined, with `content` not read, when the temporary file may not be made as it has to be
   */
  private async swap(abspath: string, path: string, temporary: string, info: Deno.FileInfo, content: Content, noted: boolean): Promise<Placed | undefined> {
    const file = await this.makeTemporary(temporary, info);
    if (!file) return undefined;
    try {
      await writeContent(file, content);
    } finally {
      file.close();
    }
    const replaced = noted ? await this.replacing.note(abspath) : undefined;
    try {
      await Deno.lstat(path);
      await Deno.rename(temporary, path);
      return { replaced };
    } catch (error) {
      if (replaced) await this.replacing.settle(replaced);
      if (!(error instanceof Deno.errors.PermissionDenied)) throw error;
      await Deno.chmod(temporary, 0o600);
      return await this.copyInto(abspath, (await Deno.open(temporary, { read: true })).readable);
    }
  }

  private async copyInto(abspath: string, content: Content): Promise<Placed> {
    const replaced = await this.replacing.copyInto(abspath, content);
    if (replaced) return { replaced };
    const file = await Deno.open(abspath, { write: true, truncate: true });
    try {
      await writeContent(file, content);
    } finally {
      file.close();
    }
    return {};
  }

  async link(id: string, path: string): Promise<boolean> {
    if (!(await Deno.lstat(path)).isFile) return false;
    const abspath = this.getAbspath(id);
    await Deno.mkdir(dirname(abspath), { recursive: true });
    return await Deno.link(path, abspath).then(() => true, () => false);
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

  /** Returns basic file stats (size, timestamps, permissions), once no content is being copied into the file. */
  async stat(id: string): Promise<FileStat> {
    const abspath = this.getAbspath(id);
    await copied(abspath);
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
    await superseded(abspath);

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
