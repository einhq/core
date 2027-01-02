/** Having the disk itself take files and their names, so that a power cut leaves them there. */

import { dirname } from '@std/path';
import { Semaphore } from '../../lib/async/mod.ts';

/** Puts on the disk itself which files `folder` has, and their names. */
export async function syncFolder(folder: string): Promise<void> {
  const entries = await Deno.open(folder, { read: true });
  try {
    await entries.sync();
  } finally {
    entries.close();
  }
}

/** Whether `error` says that what was asked to sync has no such thing, as a device or a folder on some filesystems, not that the disk failed. */
const isNotSyncable = (error: unknown): boolean => (error as { code?: string } | null)?.code === 'EINVAL';

/** Puts what was written to `file` on the disk itself. */
export async function syncContent(file: Deno.FsFile): Promise<void> {
  await file.sync().catch((error) => {
    if (!isNotSyncable(error)) throw error;
  });
}

/**
 * Syncs of files asked for at once, by all who ask. A disk takes what waits together: on a spinning one 32 at
 * a time cost a fifth of what one after another does.
 */
const SYNCS_AT_ONCE = 32;
const syncs = new Semaphore(SYNCS_AT_ONCE);

/** Puts the content of each of the closed files at `paths` on the disk itself. After one that fails no more are begun. */
export async function syncFiles(paths: string[]): Promise<void> {
  const waiting = paths.values();
  let hasFailed = false;
  const settled = await Promise.allSettled(Array.from({ length: Math.min(SYNCS_AT_ONCE, paths.length) }, async () => {
    for (const path of waiting) {
      await syncs.acquire();
      try {
        if (hasFailed) return;
        // For writing where that is allowed: a network share need not pass on the sync of a file open to read
        const file = await Deno.open(path, { write: true }).catch(() => Deno.open(path, { read: true }));
        try {
          await syncContent(file);
        } finally {
          file.close();
        }
      } catch (error) {
        hasFailed = true;
        throw error;
      } finally {
        syncs.release();
      }
    }
  }));
  const failed = settled.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
}

/**
 * Puts the names of what is at `paths` on the disk itself, and those of the folders they are in, which may be as
 * new. A folder EiN may not read is passed over, and so is one that is gone, with what was in it.
 */
export async function syncNames(...paths: string[]): Promise<void> {
  for (const folder of new Set(paths.flatMap((path) => [dirname(path), dirname(dirname(path))]))) {
    await syncFolder(folder).catch((error) => {
      if (!isNotSyncable(error) && !(error instanceof Deno.errors.PermissionDenied) && !(error instanceof Deno.errors.NotFound)) throw error;
    });
  }
}
