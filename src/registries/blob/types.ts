import { RegistryIf, ResourceOptions } from '../types.ts';

/** Synchronous get/set IO pair used by in-memory handles. */
export interface BlobIO {
  get: () => Uint8Array;
  set: (data: Uint8Array) => void;
}

export type BlobStat = {
  size: number;
  mtime?: number;
  birthtime?: number;
};

export type BlobStatX = BlobStat & {
  mimetype: string;
  sha256: string;
};

export interface BlobRegistryIf extends RegistryIf<ResourceOptions, BlobStat, BlobStatX> {
  /**
   * Put `data` in place of what `id` holds, creating it when it is not there. The change is one
   * step: whoever reads meanwhile gets the content before or after, and a stop part-way leaves
   * the one or the other.
   */
  replace(id: string, data: Uint8Array, opts: ResourceOptions): Promise<void>;
}
