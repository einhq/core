import type { Content } from '../content.ts';
import type { Retired, Settle, WriteNote } from '../file/types.ts';
import { RegistryIf, ResourceOptions } from '../types.ts';

export type { Settle, WriteNote };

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
   * Put `content` in place of what `id` holds, creating it when it is not there. The change is one
   * step, once all of it has come: whoever reads meanwhile gets the content before or after, and a
   * stream that breaks off or a stop part-way leaves the one or the other.
   * @returns from a registry that keeps note of it, what to call once the new content is recorded: until
   * then a later `init` tells `id` in {@link finished}
   */
  replace(id: string, content: Content, opts: ResourceOptions): Promise<Settle | void>;

  /**
   * Keeps note that the content of `id`, which is made when it is not there, is about to change through an
   * open handle. To be called before the handle is opened, since that may empty the object.
   * @returns with `settle` to call once what the object then holds is recorded: until then a later `init` tells `id`
   * in {@link finished}
   */
  noteWrite?(id: string, opts: ResourceOptions): Promise<WriteNote | void>;

  /** The ids whose new content `replace` put in place, or `noteWrite` told of, and was not settled before a stop, or an error. */
  finished?(): string[];

  /** Says that what `id`, one of {@link finished}, holds now is recorded wherever it is to be known. */
  settleFinished?(id: string): Promise<void>;

  /** Removes `id` once the handles open on it are closed; from now on no new one opens. */
  retire?(id: string): Retired;
}
