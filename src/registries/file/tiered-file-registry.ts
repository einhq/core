/**
 * TieredFileRegistry - routes a file's bytes to one of several backing
 * registries based on its storage tier (see {@link tierOf}). It is given one
 * registry per tier, by the tier's name (a DiskFileRegistry in the folder of
 * each tier on disk, a PgBlob-backed registry for the db tier), and delegates
 * every operation to the right one.
 *
 * Routing needs the node attrs: `touch`/`open`/`stat`/`statX`/`delete` receive
 * them as `opts`. `exists`/`list`/`count` (and any call without attrs) fan out
 * across backends, which is safe because ids are globally unique ULIDs.
 */

import { dirname } from '@std/path';
import { IdLockManager } from '../../lib/async/mod.ts';
import { createSha256 } from '../../lib/hash/mod.ts';
import { type Content, contentChunks } from '../content.ts';
import { ResourceHandleIf, ResourceMode, ResourceOptions } from '../types.ts';
import { syncNames } from './disk-sync.ts';
import { type FileTier, tierOf } from './tier.ts';
import { FileRegistryIf, FileStat, FileStatX, Made, Retired, Settle, WriteNote } from './types.ts';

/** Where each tier's files are kept. What belongs on a tier that is not given is kept on the safe one. */
type TierRegistries = { safe: FileRegistryIf } & Partial<Record<FileTier, FileRegistryIf>>;

/** What a node says its file's content is: how long, and its hash when that is known. */
type KnownContent = { size: number; sha256?: string | null };

/** How a copy is made: `mtime` is when the content was written, for a tier that does not say. */
type CopyOptions = { mtime?: number; signal?: AbortSignal };

/** Whether two paths lead to one file on disk, as when one tier's folder is a link to the other's. */
const isOneFile = async (a: string | undefined, b: string | undefined): Promise<boolean> => {
  if (a === undefined || b === undefined) return false;
  const [one, other] = await Promise.all([Deno.stat(a), Deno.stat(b)]);
  return one.ino !== null && one.ino === other.ino && one.dev === other.dev;
};

/** What is at `path`, a symlink not followed; undefined when nothing is. */
const entryAt = async (path: string): Promise<Deno.FileInfo | undefined> => {
  try {
    return await Deno.lstat(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
};

/** Has the disk itself take the file at `path` and its name: the file, its folder and the one that is in. */
const syncFile = async (path: string): Promise<void> => {
  const file = await Deno.open(path, { read: true });
  try {
    await file.sync();
  } finally {
    file.close();
  }
  await syncNames(path);
};

/** Has the disk itself take that the file at `path` is gone, whose folder may have gone with it. */
const syncFolderOf = async (path: string): Promise<void> => {
  const opened = await Deno.open(dirname(path), { read: true }).catch((error) => {
    if (error instanceof Deno.errors.NotFound) return Deno.open(dirname(dirname(path)), { read: true });
    throw error;
  });
  try {
    await opened.sync();
  } finally {
    opened.close();
  }
};

export class TieredFileRegistry implements FileRegistryIf {
  private readonly safe: FileRegistryIf;
  /** Copies of one file to another tier take turns: one that fails removes what it left there. */
  private readonly copyLocks = new IdLockManager();

  constructor(private readonly tiers: TierRegistries) {
    this.safe = tiers.safe;
  }

  /** Distinct backend instances, the safe tier's first: two tiers may share one. */
  private uniqueBackends(): FileRegistryIf[] {
    return [...new Set([this.safe, ...Object.values(this.tiers)].filter((backend) => backend !== undefined))];
  }

  private backendFor(tier: FileTier): FileRegistryIf {
    return this.tiers[tier] ?? this.safe;
  }

  private route(opts?: ResourceOptions): FileRegistryIf {
    return this.backendFor(tierOf(opts));
  }

  /** Find the backend that actually holds `id` (used when attrs are unavailable). */
  private async probe(id: string): Promise<FileRegistryIf | undefined> {
    for (const backend of this.uniqueBackends()) {
      if (await backend.exists(id)) {
        return backend;
      }
    }

    return undefined;
  }

  async init(): Promise<void> {
    for (const backend of this.uniqueBackends()) {
      await backend.init();
    }
  }

  finished(): string[] {
    return this.uniqueBackends().flatMap((backend) => backend.finished?.() ?? []);
  }

  async statFinished(id: string, opts: ResourceOptions): Promise<FileStatX> {
    const routed = this.route(opts);
    for (const backend of [routed, ...this.uniqueBackends()]) {
      if (backend.finished?.().includes(id) && await backend.exists(id)) return await backend.statX(id, opts);
    }
    return await routed.statX(id, opts);
  }

  async settleFinished(id: string): Promise<void> {
    for (const backend of this.uniqueBackends()) await backend.settleFinished?.(id);
  }

  async dispose(): Promise<void> {
    for (const backend of this.uniqueBackends()) {
      await backend.dispose();
    }
  }

  touch(id: string, opts: ResourceOptions): Promise<boolean> {
    return this.route(opts).touch(id, opts);
  }

  open(
    id: string,
    opts: ResourceOptions,
    mode?: ResourceMode,
  ): Promise<ResourceHandleIf<ResourceOptions, FileStat, FileStatX>> {
    return this.route(opts).open(id, opts, mode);
  }

  replace(id: string, content: Content, opts: ResourceOptions): Promise<Settle | void> {
    return this.route(opts).replace(id, content, opts);
  }

  async syncName(id: string, opts: ResourceOptions): Promise<void> {
    await this.route(opts).syncName?.(id, opts);
  }

  async syncMade(made: Made[]): Promise<void> {
    for (const [backend, own] of Map.groupBy(made, ({ opts }) => this.route(opts))) await backend.syncMade?.(own);
  }

  async noteWrite(id: string, opts: ResourceOptions): Promise<WriteNote | void> {
    return await this.route(opts).noteWrite?.(id, opts);
  }

  /**
   * For a file whose attrs are about to lead to another tier than the one it was routed to by
   * `before`: puts its content on the safe tier, or finds it there. What `copyToSafe` left on the
   * volatile tier is `dropVolatile`'s to remove. Content that is on neither tier, or is not what
   * `known` says, is an error, unless the file was read from the safe tier, where it is still
   * looked for, as when that disk is not mounted.
   * @returns whether the file belongs on the safe tier now; false for one without content yet
   */
  async settleOnSafe(id: string, before: ResourceOptions, after: ResourceOptions, known: KnownContent): Promise<boolean> {
    if (!(await this.statVolatile(id))?.size) {
      const size = await this.safe.exists(id) ? (await this.safe.stat(id)).size : 0;
      if (known.size === 0) return size > 0;
      if (tierOf(before) === 'safe' || size === known.size) return true;
      throw new Error(`its node says ${known.size} bytes, and they are on neither tier`);
    }
    if (await this.locate(id, before, known) === 'volatile') {
      await this.copyToSafe(id, after, known);
      await this.syncSafe(id);
    }
    return true;
  }

  /** What the volatile tier has of `id` in a file of its own; undefined when nothing, or when the tiers share the file. */
  async statVolatile(id: string): Promise<FileStat | undefined> {
    const volatile = this.backendFor('volatile');
    if (volatile === this.safe || !await volatile.exists(id)) return undefined;
    const stat = await volatile.stat(id);
    return await this.safe.exists(id) && await isOneFile((await this.safe.stat(id)).path, stat.path) ? undefined : stat;
  }

  /**
   * Which of the safe and the volatile tier has the content `known` tells of for `id`; undefined when
   * neither has any. Where both have some, their hashes decide, and content that `known` does not explain
   * is an error: it may be the only copy of what the file held.
   */
  async locate(id: string, opts: ResourceOptions, known: KnownContent): Promise<'safe' | 'volatile' | undefined> {
    const spare = await this.statVolatile(id);
    const main = await this.safe.exists(id) ? await this.safe.stat(id) : undefined;
    const onVolatile = spare?.size === known.size;
    if (main?.size !== known.size) {
      if (onVolatile) return 'volatile';
      if (!main?.size && !spare?.size) return undefined;
      throw new Error(`its node says ${known.size} bytes, the safe tier has ${main?.size ?? 0} and the volatile tier ${spare?.size ?? 0}`);
    }
    if (!spare || spare.size === 0) return 'safe';
    if (known.size === 0) throw new Error(`the volatile tier has ${spare.size} bytes of it, and its node says it is empty`);

    const [kept, other] = await Promise.all([this.safe.statX(id), this.backendFor('volatile').statX(id)]);
    if (kept.sha256 === (known.sha256 ?? other.sha256)) return 'safe';
    if (onVolatile && (known.sha256 ? other.sha256 === known.sha256 : tierOf(opts) === 'volatile')) return 'volatile';
    throw new Error('the safe tier and the volatile tier have different bytes of it, and its node does not say which are its own');
  }

  /**
   * Copies the content of `id` from the volatile tier to the safe tier, in one step and read-only
   * where `opts` say it is frozen. Content that is not what `known` says, or that is written
   * meanwhile, is an error, with the safe tier as it was. The volatile tier keeps its own, for
   * `dropVolatile` to remove.
   * @returns what the volatile tier had, to tell a later write there by
   */
  async copyToSafe(id: string, opts: ResourceOptions, known: KnownContent): Promise<FileStat> {
    return await this.copyLocks.withLocks([id], () => this.copy(id, 'volatile', 'safe', opts, known));
  }

  private async copy(id: string, from: FileTier, to: FileTier, opts: ResourceOptions, known: KnownContent, { mtime, signal }: CopyOptions = {}): Promise<FileStat> {
    const [source, target] = [this.backendFor(from), this.backendFor(to)];
    const before = await source.stat(id);
    const wasThere = await target.exists(id);
    const reading = await source.open(id, opts, 'r');
    let sha256: string | undefined;
    const checked = async function* () {
      const hasher = createSha256();
      let size = 0;
      for await (const chunk of contentChunks(reading.readable)) {
        signal?.throwIfAborted();
        hasher.update(chunk);
        size += chunk.length;
        yield chunk;
      }
      const after = await source.stat(id);
      if (size !== known.size || after.size !== before.size || after.mtime !== before.mtime) throw new Error('its bytes changed while they were copied');
      sha256 = hasher.hex();
      if (known.sha256 && sha256 !== known.sha256) throw new Error(`its bytes on the ${from} tier are not the ones its node has the hash of`);
    };
    try {
      // Written as one that is not frozen: a read-only file takes no content.
      const settle = await target.replace(id, ReadableStream.from(checked()), { ...opts, frozen: false } as ResourceOptions);
      // The content is the one the node tells of already
      await settle?.();
      const copied = await target.statX(id);
      if (copied.size !== known.size || copied.sha256 !== sha256) throw new Error(`the ${to} tier did not keep the bytes it was given`);
      const written = before.mtime ?? mtime;
      if (copied.path !== undefined && written !== undefined) await Deno.utime(copied.path, new Date(written), new Date(written));
    } catch (error) {
      if (!wasThere) await target.delete(id).catch(() => {});
      throw error;
    } finally {
      await reading.close();
      if (await target.exists(id)) await target.touch(id, opts);
    }
    return before;
  }

  /** What the tier `tier` has of `id`; undefined when nothing. */
  async statOn(id: string, tier: FileTier): Promise<FileStat | undefined> {
    const backend = this.backendFor(tier);
    return await backend.exists(id) ? await backend.stat(id) : undefined;
  }

  /** Whether the tiers `a` and `b` keep `id`, which one of them has, in the same place, as when one's folder is a link to the other's. */
  async isOnePlace(id: string, a: FileTier, b: FileTier): Promise<boolean> {
    if (this.backendFor(a) === this.backendFor(b)) return true;
    const [one, other] = await Promise.all([this.statOn(id, a), this.statOn(id, b)]);
    // The folders, since two names of one file may also be in two places
    return one?.path !== undefined && other?.path !== undefined && await isOneFile(dirname(one.path), dirname(other.path));
  }

  /** What else leads to the bytes the tier `from` has of `id`, or that they are elsewhere themselves; undefined for a file of its own. */
  async sharedOn(id: string, from: FileTier, to: FileTier): Promise<string | undefined> {
    const path = (await this.statOn(id, from))?.path;
    const info = path === undefined ? undefined : await entryAt(path);
    if (!info) return undefined;
    if (info.isSymlink) return 'its stored file is a link to bytes kept elsewhere';
    // One name may be what a move to the other tier left there
    const names = (info.nlink ?? 1) - 1 - (await isOneFile(path, (await this.statOn(id, to))?.path) ? 1 : 0);
    return names > 0 ? `its bytes have ${names} other name${names > 1 ? 's' : ''} on the disk` : undefined;
  }

  /** Throws when the tier `to` has something for `id` that is not the content `known` tells of, which the tier `from` has. */
  async assertFree(id: string, from: FileTier, to: FileTier, known: KnownContent): Promise<void> {
    const there = await this.statOn(id, to);
    if (!there) return;
    if (there.path !== undefined && (await entryAt(there.path))?.isSymlink) throw new Error(`the ${to} tier has a link in its place`);
    if (there.size === 0) return;
    const expected = known.sha256 ?? (await this.backendFor(from).statX(id)).sha256;
    if ((await this.backendFor(to).statX(id)).sha256 !== expected) throw new Error(`the ${to} tier has other bytes of it already`);
  }

  /**
   * Has the tier `to`, which is another place than `from` and passed `assertFree`, hold the content of `id`
   * too: as one file with two names where both are on one filesystem, and otherwise as a copy, made and
   * checked as `copyToSafe` makes one. The disk itself has it when this returns.
   * @returns what the tier `from` had, to tell a later write there by
   */
  async copyTo(id: string, from: FileTier, to: FileTier, opts: ResourceOptions, known: KnownContent, copyOpts?: CopyOptions): Promise<FileStat> {
    return await this.copyLocks.withLocks([id], async () => {
      const [before, there] = [await this.backendFor(from).stat(id), await this.statOn(id, to)];
      const isLinked = before.path !== undefined && (there ? await isOneFile(before.path, there.path) : await this.backendFor(to).link?.(id, before.path));
      if (!isLinked) await this.copy(id, from, to, opts, known, copyOpts);
      const path = (await this.statOn(id, to))?.path;
      if (path !== undefined) await syncFile(path);
      return before;
    });
  }

  /** Removes what the tier `tier` has of `id`, which is read on another, once nobody has it open. The disk itself has it gone then. */
  retireOn(id: string, tier: FileTier): Retired {
    const backend = this.backendFor(tier);
    const remove = async () => {
      const path = (await this.statOn(id, tier))?.path;
      await backend.delete(id);
      if (path !== undefined) await syncFolderOf(path);
    };
    return backend.retire?.(id) ?? { isRead: false, gone: remove() };
  }

  /** The ids the safe tier has a file for. */
  listSafe(): Promise<AsyncIterable<string>> {
    return this.safe.list();
  }

  /** What the safe tier has of `id`; undefined when nothing. */
  async statSafe(id: string): Promise<FileStat | undefined> {
    return await this.safe.exists(id) ? await this.safe.stat(id) : undefined;
  }

  /** `statSafe` with the hash and the mimetype of its bytes, which are read. */
  async statXSafe(id: string): Promise<FileStatX | undefined> {
    return await this.safe.exists(id) ? await this.safe.statX(id) : undefined;
  }

  /** Has the disk itself take what the safe tier has of `id`, so that a power cut leaves it there: the tiers may be on two disks. */
  async syncSafe(id: string): Promise<void> {
    const { path } = await this.safe.stat(id);
    if (path !== undefined) await syncFile(path);
  }

  /**
   * Removes what the volatile tier has of `id`, when it is empty or the same as what the safe tier has in a file
   * of its own: `isSame` says that it is, for who copied it and has seen neither change since.
   */
  async dropVolatile(id: string, isSame = false): Promise<void> {
    const spare = await this.statVolatile(id);
    if (!spare || !await this.safe.exists(id)) return;
    const volatile = this.backendFor('volatile');
    if (spare.size > 0 && !isSame) {
      if ((await this.safe.stat(id)).size !== spare.size) return;
      const [kept, other] = await Promise.all([this.safe.statX(id), volatile.statX(id)]);
      if (kept.sha256 !== other.sha256) return;
    }
    await volatile.delete(id);
  }

  /** Removes what the safe tier has of `id`, when the volatile tier has a file of its own for it. */
  async dropSafe(id: string): Promise<void> {
    if (await this.statVolatile(id)) await this.safe.delete(id);
  }

  async exists(id: string): Promise<boolean> {
    return (await this.probe(id)) !== undefined;
  }

  async stat(id: string, opts?: ResourceOptions): Promise<FileStat> {
    const backend = opts !== undefined ? this.route(opts) : await this.probe(id);
    if (!backend) {
      throw new Error(`no file found: ${id}`);
    }

    return backend.stat(id, opts);
  }

  async statX(id: string, opts?: ResourceOptions): Promise<FileStatX> {
    const backend = opts !== undefined ? this.route(opts) : await this.probe(id);
    if (!backend) {
      throw new Error(`no file found: ${id}`);
    }

    return backend.statX(id, opts);
  }

  async delete(id: string, opts?: ResourceOptions): Promise<boolean> {
    if (opts !== undefined) {
      return this.route(opts).delete(id, opts);
    }

    // No attrs: delete from whichever backend holds it.
    let deleted = false;
    for (const backend of this.uniqueBackends()) {
      if (await backend.delete(id)) {
        deleted = true;
      }
    }

    return deleted;
  }

  async list(id?: string): Promise<AsyncIterable<string>> {
    const backends = this.uniqueBackends();
    const iterables = await Promise.all(backends.map((b) => b.list(id)));

    return (async function* () {
      const seen = new Set<string>();
      for (const it of iterables) {
        for await (const name of it) {
          if (!seen.has(name)) {
            seen.add(name);
            yield name;
          }
        }
      }
    })();
  }

  async count(id?: string): Promise<number> {
    let count = 0;
    for await (const _name of await this.list(id)) {
      count++;
    }

    return count;
  }
}
