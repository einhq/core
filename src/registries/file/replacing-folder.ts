/**
 * The folder where the new content of files collects before it takes the place of the old. It is under
 * a store's root, where no mount shows it: what a stop leaves in it is acted on with EiN's own rights.
 *
 *   .<uuid>.tmp   content, as it comes
 *   .<uuid>.to    names the file that content, whole by now, is being copied into
 *   .<uuid>.size  names that file too, with the size it has, while room is made in it for the content
 *   .<uuid>.done  names a file that has its new content, or is about to, until {@link ReplacingFolder.settle} is told
 *   .<uuid>.at    names a temporary file outside the folder, beside the file it is to be renamed over
 *   .<uuid>.<bucket>.<name>.open  empty: the file `<bucket>/<name>` of the store is open for writing, or was at a stop
 *
 * All but the first and the last are notes for {@link ReplacingFolder.recover}, in JSON, which one cut short
 * is not: the path, relative to the folder, as a string, or `{ path, size }`.
 */

import { basename, dirname, join, relative, resolve } from '@std/path';
import { createLogger } from '../../managers/logger/mod.ts';
import { type Content, contentChunks } from '../content.ts';

const logger = createLogger('replacing-folder');

const TEMPORARY = /^\.([0-9a-f-]{36})\.tmp$/;
const NOTE = /^\.([0-9a-f-]{36})\.(at|done|size|to)$/;
const OPEN_NOTE = /^\.[0-9a-f-]{36}\.([^./]+)\.([^/]+)\.open$/;
const CHUNK = 256 * 1024;

/** The uuids this process is at work with, which another registry on the same folder leaves alone. */
const active = new Set<string>();

/** The copies this process is making, by the inode copied into: the file may be opened by another of its names, in another mount. */
const copies = new Map<string, Promise<void>>();

/** The copies that failed, by uuid, and the file each left a part in: the next start finishes them from the content kept. */
const unfinished = new Map<string, { folder: string; path: string; inode: string | undefined }>();

/** A name for a temporary file, which {@link isTemporaryName} knows again. */
export function temporaryName(uuid: string = crypto.randomUUID()): string {
  return `.${uuid}.tmp`;
}

export function isTemporaryName(name: string): boolean {
  return TEMPORARY.test(name);
}

async function inodeOf(path: string): Promise<string> {
  const { dev, ino } = await Deno.stat(path);
  return `${dev}:${ino}`;
}

/** Waits while content is being copied into the file at `path`, which until then holds a part of it. */
export async function copied(path: string): Promise<void> {
  while (copies.size > 0) {
    const copy = copies.get(await inodeOf(path).catch(() => ''));
    if (!copy) return;
    await copy;
  }
}

/** Runs `copy`, which copies into the file at `path`, after any other copy into it. */
async function copying<T>(path: string, copy: () => Promise<T>): Promise<T> {
  let inode = await inodeOf(path);
  while (copies.has(inode)) {
    await copies.get(inode);
    inode = await inodeOf(path);
  }
  const done = copy();
  copies.set(inode, done.then(() => {}, () => {}));
  try {
    return await done;
  } finally {
    copies.delete(inode);
  }
}

async function leaveUnfinished(folder: string, uuid: string, path: string): Promise<void> {
  unfinished.set(uuid, { folder, path: resolve(path), inode: await inodeOf(path).catch(() => undefined) });
}

/** Drops what waits to be copied into the file at `path`, which has been given other content, or is gone. */
export async function superseded(path: string): Promise<void> {
  if (unfinished.size === 0) return;
  const inode = await inodeOf(path).catch(() => undefined);
  for (const [uuid, waiting] of unfinished) {
    if (waiting.path !== resolve(path) && (inode === undefined || waiting.inode !== inode)) continue;
    unfinished.delete(uuid);
    for (const name of [`.${uuid}.to`, temporaryName(uuid)]) await Deno.remove(join(waiting.folder, name)).catch(() => {});
  }
}

async function writeAll(file: Deno.FsFile, bytes: Uint8Array): Promise<void> {
  for (let at = 0; at < bytes.length;) at += await file.write(bytes.subarray(at));
}

/** Writes all of `content` at the position of `file`, to the disk itself. */
export async function writeContent(file: Deno.FsFile, content: Content): Promise<void> {
  for await (const chunk of contentChunks(content)) await writeAll(file, chunk);
  await file.syncData();
}

/** Writes what `from` has from its position on at the position of `to`, to the disk itself. */
async function copyRest(from: Deno.FsFile, to: Deno.FsFile): Promise<void> {
  const buffer = new Uint8Array(CHUNK);
  for (let read = await from.read(buffer); read !== null; read = await from.read(buffer)) await writeAll(to, buffer.subarray(0, read));
  await to.syncData();
}

/** Whether `from` goes on with exactly `bytes`, read into `buffer`, which is as long as they are at least. */
async function continuesWith(from: Deno.FsFile, bytes: Uint8Array, buffer: Uint8Array): Promise<boolean> {
  let length = 0;
  while (length < bytes.length) {
    const read = await from.read(buffer.subarray(length, bytes.length));
    if (read === null) return false;
    length += read;
  }
  return bytes.every((byte, at) => byte === buffer[at]);
}

/**
 * Finishes the copy of the file `source` into the file `target` that was cut short, which left a
 * beginning of the one in the other. A `target` that holds anything else is whole: the copy had not
 * begun, or the file has been written since. When there is no room for the rest it is left as it was.
 * @returns whether `target` now holds what `source` does
 */
async function finishCopy(source: string, target: string): Promise<boolean> {
  const from = await Deno.open(source, { read: true });
  try {
    const to = await Deno.open(target, { read: true, write: true });
    try {
      const { size } = await to.stat();
      const [there, buffer] = [new Uint8Array(CHUNK), new Uint8Array(CHUNK)];
      for (let read = await to.read(there); read !== null; read = await to.read(there)) {
        if (!await continuesWith(from, there.subarray(0, read), buffer)) return false;
      }
      try {
        await copyRest(from, to);
      } catch (error) {
        await to.truncate(size);
        throw error;
      }
      return true;
    } finally {
      to.close();
    }
  } finally {
    from.close();
  }
}

/** Cuts the file at `path` back to `size` when all it has after that is zeros, which made room in it. */
async function cutBack(path: string, size: number): Promise<void> {
  const file = await Deno.open(path, { read: true, write: true });
  try {
    if ((await file.stat()).size <= size) return;
    await file.seek(size, Deno.SeekMode.Start);
    const buffer = new Uint8Array(CHUNK);
    for (let read = await file.read(buffer); read !== null; read = await file.read(buffer)) {
      if (buffer.subarray(0, read).some((byte) => byte !== 0)) return;
    }
    await file.truncate(size);
    await file.syncData();
  } finally {
    file.close();
  }
}

/** Puts on the disk itself which files `folder` has, and their names. */
async function syncFolder(folder: string): Promise<void> {
  const entries = await Deno.open(folder, { read: true });
  try {
    await entries.sync();
  } finally {
    entries.close();
  }
}

/** Notes `path`, with the `size` given, in `folder`, on the disk itself before what it is a note of happens. */
async function writeNote(folder: string, uuid: string, kind: 'at' | 'done' | 'size' | 'to', path: string, size?: number): Promise<string> {
  const note = join(folder, `.${uuid}.${kind}`);
  const name = relative(folder, resolve(path));
  await Deno.mkdir(folder, { recursive: true });
  const file = await Deno.open(note, { write: true, createNew: true, mode: 0o600 });
  try {
    await writeContent(file, new TextEncoder().encode(JSON.stringify(size === undefined ? name : { path: name, size })));
  } catch (error) {
    await Deno.remove(note).catch(() => {});
    throw error;
  } finally {
    file.close();
  }
  await syncFolder(folder);
  return note;
}

/** What the note at `path` in `folder` names; undefined for one a stop cut short. */
async function readNote(folder: string, path: string): Promise<{ path: string; size: number } | undefined> {
  try {
    const note: string | { path: string; size: number } = JSON.parse(await Deno.readTextFile(path));
    const { path: name, size } = typeof note === 'string' ? { path: note, size: 0 } : note;
    return { path: resolve(folder, name), size };
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** Turns the note that the content of `uuid` is to be copied into a file into the one that it has been. */
async function noteCopied(folder: string, uuid: string): Promise<string> {
  const done = join(folder, `.${uuid}.done`);
  await Deno.rename(join(folder, `.${uuid}.to`), done);
  // Before the content is removed: without it, the note that the copy is to be made says nothing
  await syncFolder(folder);
  return done;
}

/** A file that was given new content, by this process or before it started, and the note that says so. */
export type Replaced = { path: string; note: string };

export class ReplacingFolder {
  /** The folder's absolute path; undefined when there is no store to have one in. */
  readonly path: string | undefined;

  constructor(path: string | undefined) {
    this.path = path === undefined ? undefined : resolve(path);
  }

  /**
   * Runs `work` with the path of a temporary file for it to make in `folder`, and removes the file
   * after it when it is still there. One in another folder than this is noted here meanwhile, where
   * EiN may write.
   */
  async withTemporary<T>(folder: string, work: (path: string) => Promise<T>): Promise<T> {
    const uuid = crypto.randomUUID();
    const path = join(folder, temporaryName(uuid));
    active.add(uuid);
    let note: string | undefined;
    try {
      if (this.path !== undefined && resolve(folder) !== this.path) note = await writeNote(this.path, uuid, 'at', path).catch(() => undefined);
      return await work(path);
    } finally {
      await Deno.remove(path).catch(() => {});
      if (note) await Deno.remove(note).catch(() => {});
      active.delete(uuid);
    }
  }

  /**
   * Copies `content` into the file at `path`, keeping its inode and so every other link to it. The
   * content collects here first, so a stream that breaks off changes nothing, and stays until the copy
   * is done, so {@link recover} finishes one that a stop cuts short. A disk without room for the content
   * is an error with the file as it was. After an error later in the copy the file holds a part, and the
   * content stays for {@link recover}, unless the file is given other content before that.
   * @returns the file, to {@link settle}; undefined, with `content` not read, when there is no folder EiN may write in
   */
  async copyInto(path: string, content: Content): Promise<Replaced | undefined> {
    const folder = this.path;
    if (folder === undefined) return undefined;
    const uuid = crypto.randomUUID();
    const kept = join(folder, temporaryName(uuid));
    active.add(uuid);
    try {
      let file: Deno.FsFile;
      try {
        await Deno.mkdir(folder, { recursive: true });
        file = await Deno.open(kept, { write: true, createNew: true, mode: 0o600 });
      } catch (error) {
        if (error instanceof Deno.errors.PermissionDenied) return undefined;
        throw error;
      }
      try {
        await writeContent(file, content);
      } finally {
        file.close();
      }

      return await copying(path, () => this.copyKept(folder, uuid, path));
    } finally {
      if (!unfinished.has(uuid)) await Deno.remove(kept).catch(() => {});
      active.delete(uuid);
    }
  }

  /** Copies the content of `uuid`, whole in `folder`, into the file at `path`, once that has room for it. */
  private async copyKept(folder: string, uuid: string, path: string): Promise<Replaced> {
    const from = await Deno.open(join(folder, temporaryName(uuid)), { read: true });
    try {
      const to = await Deno.open(path, { write: true });
      try {
        const note = await writeNote(folder, uuid, 'to', path);
        let copied = false;
        try {
          await this.empty(folder, uuid, to, path, (await from.stat()).size);
          await superseded(path);
          try {
            await copyRest(from, to);
          } catch (error) {
            await leaveUnfinished(folder, uuid, path);
            logger.error('new content is only partly in a file; the next start puts the rest in', { path, error });
            throw error;
          }
          copied = true;
          return { path, note: await noteCopied(folder, uuid) };
        } catch (error) {
          if (!copied) throw error;
          logger.warn('no note of new content that is in a file', { path, error });
          return { path, note };
        } finally {
          if (!copied && !unfinished.has(uuid)) await Deno.remove(note).catch(() => {});
        }
      } finally {
        to.close();
      }
    } finally {
      from.close();
    }
  }

  /**
   * Empties `file`, the one at `path`, once the disk has room for `size` bytes in it, which is tried by
   * lengthening it with zeros. Without that room it is cut back to what it was, and the error thrown.
   */
  private async empty(folder: string, uuid: string, file: Deno.FsFile, path: string, size: number): Promise<void> {
    const before = await file.stat();
    const note = size > before.size ? await writeNote(folder, uuid, 'size', path, before.size) : undefined;
    try {
      if (note) {
        await file.seek(before.size, Deno.SeekMode.Start);
        const zeros = new Uint8Array(CHUNK);
        for (let left = size - before.size; left > 0; left -= CHUNK) await writeAll(file, zeros.subarray(0, left));
        await file.syncData();
        await file.seek(0, Deno.SeekMode.Start);
      }
      await file.truncate(0);
    } catch (error) {
      await file.truncate(before.size);
      if (before.atime && before.mtime) await file.utime(before.atime, before.mtime).catch(() => {});
      if (note) await Deno.remove(note).catch(() => {});
      throw error;
    }
    if (note) await Deno.remove(note).catch(() => {});
  }

  /**
   * Finishes the copies that a stop or an error cut short and removes what else a stop left. One that
   * cannot be finished, as when the file may not be written, is kept for the next time. It throws nothing:
   * the store may be one EiN only reads.
   * @returns the files whose copies it finished, and those given new content or opened for writing earlier
   * that are not settled
   */
  async recover(): Promise<Replaced[]> {
    if (this.path === undefined) return [];
    const folder = this.path;
    const names = await Array.fromAsync(Deno.readDir(folder), ({ name }) => name).catch(() => []);
    const finished: Replaced[] = [];
    const kept = new Set<string>();

    // By kind, `size` before `to`: a file is cut back to what it held before content is compared with that
    const notes = names.flatMap((name) => {
      const [, uuid, kind] = name.match(NOTE) ?? [];
      return uuid === undefined || active.has(uuid) ? [] : [{ name, uuid, kind }];
    }).sort((a, b) => a.kind.localeCompare(b.kind));

    for (const { name, uuid, kind } of notes) {
      const note = join(folder, name);
      let path: string | undefined;
      try {
        const noted = await readNote(folder, note);
        // Without a whole note, what it was to be a note of had not begun
        if (noted !== undefined) {
          const target = path = noted.path;
          if (kind === 'at') {
            if (isTemporaryName(basename(target))) await Deno.remove(target);
          } else if (kind === 'size') {
            await cutBack(target, noted.size);
          } else if (kind === 'done') {
            finished.push({ path: target, note });
            continue;
          } else if (await copying(target, () => finishCopy(join(folder, temporaryName(uuid)), target))) {
            logger.info('finished putting new content in a file, which had been cut short', { path });
            const copy = { path: target, note };
            finished.push(copy);
            copy.note = await noteCopied(folder, uuid);
            unfinished.delete(uuid);
            continue;
          }
        }
      } catch (error) {
        // Without the file, or the content, there is nothing left to do
        if (!(error instanceof Deno.errors.NotFound)) {
          kept.add(uuid);
          if (kind === 'to' && path !== undefined) await leaveUnfinished(folder, uuid, path);
          logger.warn('what was left of replacing a file is still there', { path, error });
          continue;
        }
      }
      if (kind === 'to') unfinished.delete(uuid);
      await Deno.remove(note).catch(() => {});
    }

    for (const name of names) {
      const [, bucket, file] = name.match(OPEN_NOTE) ?? [];
      if (file !== undefined) finished.push({ path: resolve(folder, '..', bucket, file), note: join(folder, name) });
    }

    for (const name of names) {
      const [, uuid] = name.match(TEMPORARY) ?? [];
      if (uuid !== undefined && !active.has(uuid) && !kept.has(uuid)) await Deno.remove(join(folder, name)).catch(() => {});
    }
    return finished;
  }

  /**
   * Notes that the file at `path` has new content, before it is put there: a stop at any moment after
   * this has {@link recover} tell the file. A disk without room for the note is an error.
   * @returns the file, to {@link settle}; undefined when there is no folder EiN may write in
   */
  async note(path: string): Promise<Replaced | undefined> {
    if (this.path === undefined) return undefined;
    try {
      return { path, note: await writeNote(this.path, crypto.randomUUID(), 'done', path) };
    } catch (error) {
      if (error instanceof Deno.errors.PermissionDenied) return undefined;
      throw error;
    }
  }

  /**
   * Notes that the file at `path`, in a bucket beside this folder, is about to be opened for writing. The note
   * is a name alone, and not synced, which costs some 0.1 ms: a filesystem that keeps the order of its
   * changes has it on the disk before the file is emptied. Where it cannot be made, as in a store EiN only
   * reads or on a full disk, the write goes on without it.
   */
  async noteOpen(path: string): Promise<Replaced | undefined> {
    if (this.path === undefined) return undefined;
    const note = join(this.path, `.${crypto.randomUUID()}.${basename(dirname(path))}.${basename(path)}.open`);
    const make = async () => (await Deno.open(note, { write: true, createNew: true, mode: 0o600 })).close();
    try {
      await make().catch(async (error) => {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
        await Deno.mkdir(this.path!, { recursive: true });
        await make();
      });
      return { path, note };
    } catch (error) {
      logger.warn('no note of a file that is opened for writing', { path, error });
      return undefined;
    }
  }

  /** Drops the note of a file's new content, once what the file holds is recorded where it has to be. */
  async settle(replaced: Replaced): Promise<void> {
    await Deno.remove(replaced.note).catch(() => {});
  }
}
