import type { Content } from '../content.ts';
import { RegistryIf, ResourceOptions } from '../types.ts';

/** Synchronous get/set IO pair used by in-memory handles. */
export interface FileIO {
  get: () => Uint8Array;
  set: (data: Uint8Array) => void;
}

export type FileStat = {
  size: number;
  mtime?: number;
  birthtime?: number;
  path?: string;
  mode?: number;
  uid?: number;
  gid?: number;
};

export type FileStatX = FileStat & {
  mimetype: string;
  sha256: string;
};

/**
 * Physical storage tier a file's bytes live on:
 * - `disk`: durable slow store (originals, RAW versions) — e.g. RAIDed NAS/NFS.
 * - `volatile`: fast regenerable store (thumbnails, crops, transcodes).
 * - `db`: PostgreSQL large object (small content: comments, events, secrets).
 */
export type FileTier = 'disk' | 'volatile' | 'db';

/** Says that what a file was given is recorded wherever it is to be known, and told to whoever goes by it. */
export type Settle = () => Promise<void>;

/** A note that a file is open for writing: `isOverdue` when it took the place of one whose content may not be recorded yet. */
export type WriteNote = { settle: Settle; isOverdue?: boolean };

export interface FileRegistryIf extends RegistryIf<ResourceOptions, FileStat, FileStatX> {
  /**
   * Put `content` in place of what `id` holds, creating it when it is not there. The change is one
   * step, once all of it has come: whoever opens it meanwhile gets the content before or after, and a
   * stream that breaks off or a stop part-way leaves the one or the other. On an SFTP server that
   * cannot rename over a file it is written in place instead, as it comes.
   * @returns from a registry that keeps note of it, what to call once the new content is recorded: until
   * then a later `init` tells `id` in {@link finished}
   */
  replace(id: string, content: Content, opts: ResourceOptions): Promise<Settle | void>;

  /**
   * Keeps note that the content of `id`, which is made when it is not there, is about to change through an
   * open handle. To be called before the handle is opened, since that may empty the file.
   * @returns with `settle` to call once what the file then holds is recorded: until then a later `init` tells `id` in
   * {@link finished}
   */
  noteWrite?(id: string, opts: ResourceOptions): Promise<WriteNote | void>;

  /**
   * The ids whose new content is in place and was not recorded before a stop, or an error: `init` finished
   * putting it there, {@link replace} had and was not settled, or {@link noteWrite} was not. What is known of their content elsewhere
   * may be of the old. Every `init` tells an id again until {@link settleFinished} is called for it.
   */
  finished?(): string[];

  /**
   * What `id`, one of {@link finished}, holds where its new content was put, which need not be where `opts`
   * lead. A registry without it has one place for a file.
   */
  statFinished?(id: string, opts: ResourceOptions): Promise<FileStatX>;

  /** Says that what `id`, one of {@link finished}, holds now is recorded wherever it is to be known, and told to whoever goes by it. */
  settleFinished?(id: string): Promise<void>;
}
