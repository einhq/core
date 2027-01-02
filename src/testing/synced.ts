/** What the disk is asked to take for good, seen by a test, and a disk that fails to. */

export type Synced = { inode: string; size: number };

const inode = ({ dev, ino }: Deno.FileInfo): string => `${dev}:${ino}`;

/** What tells the file or folder at `path` on the host from any other, as `Synced.inode` does. */
export const inodeOf = async (path: string): Promise<string> => inode(await Deno.stat(path));

/** Records what is synced while `work` runs, in order; the syncs that `fails` picks fail as a broken disk's do. */
export async function synced<T>(work: () => Promise<T>, fails: (synced: Deno.FileInfo) => boolean = () => false): Promise<{ result: T; syncs: Synced[] }> {
  const { sync, syncData } = Deno.FsFile.prototype;
  const syncs: Synced[] = [];
  const watch = (original: () => Promise<void>) =>
    async function (this: Deno.FsFile) {
      const info = await this.stat();
      if (fails(info)) throw Object.assign(new Error('Input/output error (os error 5)'), { code: 'EIO' });
      await original.call(this);
      syncs.push({ inode: inode(info), size: info.size });
    };
  Deno.FsFile.prototype.sync = watch(sync);
  Deno.FsFile.prototype.syncData = watch(syncData);
  try {
    return { result: await work(), syncs };
  } finally {
    Object.assign(Deno.FsFile.prototype, { sync, syncData });
  }
}
