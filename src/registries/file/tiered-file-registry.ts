/**
 * TieredFileRegistry - routes a file's bytes to one of several backing
 * registries based on its storage tier (see {@link tierOf}). It holds
 * references to existing, unmodified registries (DiskFileRegistry for the
 * disk/volatile tiers, a PgBlob-backed registry for the db tier) and delegates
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
import { tierOf } from './tier.ts';
import { FileRegistryIf, FileStat, FileStatX, FileTier, Settle, WriteNote } from './types.ts';

type TieredFileRegistryBackends = {
  /** Durable store for originals and frozen RAW versions (required). */
  disk: FileRegistryIf;
  /** Fast store for regenerable renditions. Falls back to `disk` if omitted. */
  volatile?: FileRegistryIf;
  /** PostgreSQL LOB store for small content. Falls back to `disk` if omitted. */
  db?: FileRegistryIf;
};

/** What a node says its file's content is: how long, and its hash when that is known. */
type KnownContent = { size: number; sha256?: string | null };

/** Whether two paths lead to one file on disk, as when one tier's folder is a link to the other's. */
const isOneFile = async (a: string | undefined, b: string | undefined): Promise<boolean> => {
  if (a === undefined || b === undefined) return false;
  const [one, other] = await Promise.all([Deno.stat(a), Deno.stat(b)]);
  return one.ino !== null && one.ino === other.ino && one.dev === other.dev;
};

/** Has the disk itself take the file at `path` and its name: the file, its folder and the one that is in. */
const syncFile = async (path: string): Promise<void> => {
  for (const each of [path, dirname(path), dirname(dirname(path))]) {
    const file = await Deno.open(each, { read: true });
    try {
      await file.sync();
    } finally {
      file.close();
    }
  }
};

export class TieredFileRegistry implements FileRegistryIf {
  private readonly disk: FileRegistryIf;
  private readonly volatile?: FileRegistryIf;
  private readonly db?: FileRegistryIf;
  /** Copies of one file to the disk tier take turns: one that fails removes what it left there. */
  private readonly copyLocks = new IdLockManager();

  constructor(backends: TieredFileRegistryBackends) {
    this.disk = backends.disk;
    this.volatile = backends.volatile;
    this.db = backends.db;
  }

  /** Distinct backend instances (dedupes shared instances, e.g. volatile === disk). */
  private uniqueBackends(): FileRegistryIf[] {
    return [...new Set([this.disk, this.volatile, this.db].filter((b): b is FileRegistryIf => !!b))];
  }

  private backendFor(tier: FileTier): FileRegistryIf {
    switch (tier) {
      case 'volatile':
        return this.volatile ?? this.disk;
      case 'db':
        return this.db ?? this.disk;
      default:
        return this.disk;
    }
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

  async noteWrite(id: string, opts: ResourceOptions): Promise<WriteNote | void> {
    return await this.route(opts).noteWrite?.(id, opts);
  }

  /**
   * For a file whose attrs are about to lead to another tier than the one it was routed to by
   * `before`: puts its content on the disk tier, or finds it there. What `copyToDisk` left on the
   * volatile tier is `dropVolatile`'s to remove. Content that is on neither tier, or is not what
   * `known` says, is an error, unless the file was read from the disk tier, where it is still
   * looked for, as when that disk is not mounted.
   * @returns whether the file belongs on the disk tier now; false for one without content yet
   */
  async settleOnDisk(id: string, before: ResourceOptions, after: ResourceOptions, known: KnownContent): Promise<boolean> {
    if (!(await this.statVolatile(id))?.size) {
      const size = await this.disk.exists(id) ? (await this.disk.stat(id)).size : 0;
      if (known.size === 0) return size > 0;
      if (tierOf(before) === 'disk' || size === known.size) return true;
      throw new Error(`its node says ${known.size} bytes, and they are on neither tier`);
    }
    if (await this.locate(id, before, known) === 'volatile') {
      await this.copyToDisk(id, after, known);
      await this.syncDisk(id);
    }
    return true;
  }

  /** What the volatile tier has of `id` in a file of its own; undefined when nothing, or when the tiers share the file. */
  async statVolatile(id: string): Promise<FileStat | undefined> {
    const volatile = this.backendFor('volatile');
    if (volatile === this.disk || !await volatile.exists(id)) return undefined;
    const stat = await volatile.stat(id);
    return await this.disk.exists(id) && await isOneFile((await this.disk.stat(id)).path, stat.path) ? undefined : stat;
  }

  /**
   * Which of the disk and the volatile tier has the content `known` tells of for `id`; undefined when
   * neither has any. Where both have some, their hashes decide, and content that `known` does not explain
   * is an error: it may be the only copy of what the file held.
   */
  async locate(id: string, opts: ResourceOptions, known: KnownContent): Promise<'disk' | 'volatile' | undefined> {
    const spare = await this.statVolatile(id);
    const main = await this.disk.exists(id) ? await this.disk.stat(id) : undefined;
    const onVolatile = spare?.size === known.size;
    if (main?.size !== known.size) {
      if (onVolatile) return 'volatile';
      if (!main?.size && !spare?.size) return undefined;
      throw new Error(`its node says ${known.size} bytes, the disk tier has ${main?.size ?? 0} and the volatile tier ${spare?.size ?? 0}`);
    }
    if (!spare || spare.size === 0) return 'disk';
    if (known.size === 0) throw new Error(`the volatile tier has ${spare.size} bytes of it, and its node says it is empty`);

    const [kept, other] = await Promise.all([this.disk.statX(id), this.backendFor('volatile').statX(id)]);
    if (kept.sha256 === (known.sha256 ?? other.sha256)) return 'disk';
    if (onVolatile && (known.sha256 ? other.sha256 === known.sha256 : tierOf(opts) === 'volatile')) return 'volatile';
    throw new Error('the disk tier and the volatile tier have different bytes of it, and its node does not say which are its own');
  }

  /**
   * Copies the content of `id` from the volatile tier to the disk tier, in one step and read-only
   * where `opts` say it is frozen. Content that is not what `known` says, or that is written
   * meanwhile, is an error, with the disk tier as it was. The volatile tier keeps its own, for
   * `dropVolatile` to remove.
   * @returns what the volatile tier had, to tell a later write there by
   */
  async copyToDisk(id: string, opts: ResourceOptions, known: KnownContent): Promise<FileStat> {
    return await this.copyLocks.withLocks([id], () => this.copyFromVolatile(id, opts, known));
  }

  private async copyFromVolatile(id: string, opts: ResourceOptions, known: KnownContent): Promise<FileStat> {
    const volatile = this.backendFor('volatile');
    const before = await volatile.stat(id);
    const wasThere = await this.disk.exists(id);
    const source = await volatile.open(id, opts, 'r');
    const checked = async function* () {
      const hasher = createSha256();
      let size = 0;
      for await (const chunk of contentChunks(source.readable)) {
        hasher.update(chunk);
        size += chunk.length;
        yield chunk;
      }
      const after = await volatile.stat(id);
      if (size !== known.size || after.size !== before.size || after.mtime !== before.mtime) throw new Error('its bytes changed while they were copied');
      if (known.sha256 && hasher.hex() !== known.sha256) throw new Error('its bytes on the volatile tier are not the ones its node has the hash of');
    };
    try {
      // Written as one that is not frozen: a read-only file takes no content.
      const settle = await this.disk.replace(id, ReadableStream.from(checked()), { ...opts, frozen: false } as ResourceOptions);
      // The content is the one the node tells of already
      await settle?.();
    } catch (error) {
      if (!wasThere) await this.disk.delete(id).catch(() => {});
      throw error;
    } finally {
      await source.close();
      if (await this.disk.exists(id)) await this.disk.touch(id, opts);
    }
    return before;
  }

  /** The ids the disk tier has a file for. */
  listDisk(): Promise<AsyncIterable<string>> {
    return this.disk.list();
  }

  /** What the disk tier has of `id`; undefined when nothing. */
  async statDisk(id: string): Promise<FileStat | undefined> {
    return await this.disk.exists(id) ? await this.disk.stat(id) : undefined;
  }

  /** `statDisk` with the hash and the mimetype of its bytes, which are read. */
  async statXDisk(id: string): Promise<FileStatX | undefined> {
    return await this.disk.exists(id) ? await this.disk.statX(id) : undefined;
  }

  /** Has the disk itself take what the disk tier has of `id`, so that a power cut leaves it there: the tiers may be on two disks. */
  async syncDisk(id: string): Promise<void> {
    const { path } = await this.disk.stat(id);
    if (path !== undefined) await syncFile(path);
  }

  /** Removes what the volatile tier has of `id`, when it is empty or the same as what the disk tier has in a file of its own. */
  async dropVolatile(id: string): Promise<void> {
    const spare = await this.statVolatile(id);
    if (!spare || !await this.disk.exists(id)) return;
    const volatile = this.backendFor('volatile');
    if (spare.size > 0) {
      if ((await this.disk.stat(id)).size !== spare.size) return;
      const [kept, other] = await Promise.all([this.disk.statX(id), volatile.statX(id)]);
      if (kept.sha256 !== other.sha256) return;
    }
    await volatile.delete(id);
  }

  /** Removes what the disk tier has of `id`, when the volatile tier has a file of its own for it. */
  async dropDisk(id: string): Promise<void> {
    if (await this.statVolatile(id)) await this.disk.delete(id);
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
