/** Having the disk itself take files and their names, so that a power cut leaves them there. */

import { dirname } from '@std/path';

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
 * Puts the name of the file at `path` on the disk itself, and that of its folder, which may be as new as
 * the file. A folder EiN may not read is passed over, and so is one that is gone, with the file in it.
 */
export async function syncNames(path: string): Promise<void> {
  for (const folder of [dirname(path), dirname(dirname(path))]) {
    await syncFolder(folder).catch((error) => {
      if (!isNotSyncable(error) && !(error instanceof Deno.errors.PermissionDenied) && !(error instanceof Deno.errors.NotFound)) throw error;
    });
  }
}
