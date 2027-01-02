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

/** Says that what a file was given is recorded wherever it is to be known, and told to whoever goes by it. */
export type Settle = () => Promise<void>;

/** A note that a file is open for writing: `isOverdue` when it took the place of one whose content may not be recorded yet. */
export type WriteNote = { settle: Settle; isOverdue?: boolean };

/** Something newly made in a registry: a file, or what has a name alone there, such as a mounted folder's folders and softlinks. */
export type Made = { id: string; opts: ResourceOptions; isFile: boolean };

/** What becomes of storage that nothing reads by its id any more: `gone` once it is removed, which waits while `isRead`, for those who have it open. */
export type Retired = { isRead: boolean; gone: Promise<void> };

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
   * Has the disk itself take the name of `id`, which {@link replace} gave new content: until then a power
   * cut may bring the old content back. Nothing for content that may be lost, or a file that is gone.
   */
  syncName?(id: string, opts: ResourceOptions): Promise<void>;

  /**
   * Has the disk itself take all of `made`, whose handles are closed: the content of the files, and every name.
   * An error means that some of it may not be there. Nothing for content that may be lost. A registry without
   * it cannot tell when its disk has them, or has them once they are written.
   */
  syncMade?(made: Made[]): Promise<void>;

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

  /**
   * Gives `id`, which is not there, the file at `path` as a further name of it, so that both are one file.
   * @returns false, with nothing made, where that cannot be: on another filesystem, or for a symlink
   */
  link?(id: string, path: string): Promise<boolean>;

  /**
   * Removes `id` once the handles open on it are closed; from now on no new one opens. A registry without it
   * can `delete` a file at any time, as whoever has it open goes on reading it.
   */
  retire?(id: string): Retired;
}
