/** Each account's folder in the upload spool, and the bodies that collect there before they replace a file. */

import { basename, dirname, join } from '@std/path';
import { ulid } from '@std/ulid';
import { ADMIN_ACCESS } from '../../../lib/access/mod.ts';
import { UPLOAD_SPOOL_PATH, VAR_PATH } from '../../../lib/paths.ts';
import { NodeAlreadyExistsError, type NodeVFS } from '../../../vfs/mod.ts';
import { NODE_TYPE_DIRECTORY } from '../../../vfs/types/directory.ts';
import { NODE_TYPE_FILE } from '../../../vfs/types/file.ts';

/** Where the uploads of the account `uid` collect. */
export const spoolDir = (uid: number): string => join(UPLOAD_SPOOL_PATH, String(uid));

/** Make the spool folder `path`, and those above it that boot has not made, only the administrator's. */
export async function makeSpoolDir(vfs: NodeVFS, path: string): Promise<void> {
  if (path === VAR_PATH || await vfs.exists(ADMIN_ACCESS, path)) return;
  await makeSpoolDir(vfs, dirname(path));
  await vfs.create(ADMIN_ACCESS, NODE_TYPE_DIRECTORY, dirname(path), basename(path), { props: { mode: 0o700 } }).catch((error) => {
    if (!(error instanceof NodeAlreadyExistsError)) throw error;
  });
}

/** A body held whole in the spool. */
type HeldBody = {
  /** Its spool file. */
  path: string;
  size: number;
  /** Remove the spool file. */
  drop: () => Promise<void>;
};

/**
 * Read `body` to its end into a spool file of the account `uid`. One that breaks off leaves
 * nothing there; what a stopped EiN leaves, the upload-reaper service removes.
 * @throws what reading `body` failed with
 */
export async function holdBody(vfs: NodeVFS, uid: number, body: ReadableStream<Uint8Array>): Promise<HeldBody> {
  const dir = spoolDir(uid);
  await makeSpoolDir(vfs, dir);
  const id = ulid();
  const path = join(dir, id);
  await vfs.create(ADMIN_ACCESS, NODE_TYPE_FILE, dir, id, { props: { mode: 0o600 }, attrs: { name: id } });
  const drop = async () => void await vfs.unlink(ADMIN_ACCESS, path, dir).catch(() => {});

  try {
    const handle = await vfs.open(ADMIN_ACCESS, path, { mode: 'w' });
    let size: number;
    try {
      await body.pipeTo(handle.writable);
      size = await handle.size();
    } finally {
      await handle.close();
    }
    return { path, size, drop };
  } catch (error) {
    await drop();
    throw error;
  }
}
