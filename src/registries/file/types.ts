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

export interface FileRegistryIf extends RegistryIf<ResourceOptions, FileStat, FileStatX> {
  /**
   * Put `content` in place of what `id` holds, creating it when it is not there. The change is one
   * step, once all of it has come: whoever opens it meanwhile gets the content before or after, and a
   * stream that breaks off or a stop part-way leaves the one or the other. On an SFTP server that
   * cannot rename over a file it is written in place instead, as it comes.
   */
  replace(id: string, content: Content, opts: ResourceOptions): Promise<void>;

  /**
   * The ids whose new content `init` finished putting in place, where a stop had cut {@link replace}
   * short: what is known of their content elsewhere is of the old.
   */
  finished?(): string[];
}
