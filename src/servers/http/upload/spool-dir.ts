/** Each account's folder in the upload spool, and the bodies that collect there before they replace a file. */

import { basename, dirname, join } from '@std/path';
import { ulid } from '@std/ulid';
import { ADMIN_ACCESS } from '../../../lib/access/mod.ts';
import { UPLOAD_SPOOL_PATH, VAR_PATH } from '../../../lib/paths.ts';
import { NodeAlreadyExistsError, type NodeVFS } from '../../../vfs/mod.ts';
import { NODE_TYPE_DIRECTORY } from '../../../vfs/types/directory.ts';
import { NODE_TYPE_FILE } from '../../../vfs/types/file.ts';
import { fileBody } from '../handlers/file-body.ts';
import type { HttpServerConfig } from '../types.ts';
import { LENGTH_ATTR, onSpoolTier } from './spool-tier.ts';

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

/** What spool files hold, as one stream. */
type SpoolContent = {
  stream: ReadableStream<Uint8Array>;
  /** Let go of the file being read. To be called once the stream is done with, read to its end or not. */
  close: () => void;
};

/**
 * The bytes of the spool files `files`, one after the other, each opened when its turn comes. One that
 * has fewer than its `size`, as a power cut leaves it, is an error, so nothing is stored with a part missing.
 */
export function spoolContent(vfs: NodeVFS, files: { path: string; size: number }[]): SpoolContent {
  const stop = new AbortController();
  let next = 0;
  let left = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        if (!reader) {
          const file = files[next];
          if (!file) return controller.close();
          stop.signal.throwIfAborted();
          const handle = await vfs.open(ADMIN_ACCESS, file.path, { mode: 'r' });
          // Given up on while it was being opened, it is closed by the body, which reads nothing then
          reader = fileBody(handle, file.size, stop.signal).getReader();
          left = file.size;
          next++;
        }
        const { done, value } = await reader.read();
        if (!done) {
          left -= value.length;
          return controller.enqueue(value);
        }
        reader = undefined;
        if (left > 0) throw new Error(`${files[next - 1].path} is ${left} bytes short`);
      }
    },
    cancel: (reason) => stop.abort(reason),
  }, { highWaterMark: 0 });
  return { stream, close: () => stop.abort() };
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
 * Read `body`, of `length` bytes when that is known, to its end into a spool file of the account `uid`.
 * One that breaks off leaves nothing there; what a stopped EiN leaves, the upload-reaper service removes.
 * @throws what reading `body` failed with
 */
export async function holdBody(
  config: Pick<HttpServerConfig, 'vfs' | 'env'>,
  uid: number,
  body: ReadableStream<Uint8Array>,
  length: number | undefined,
): Promise<HeldBody> {
  const { vfs } = config;
  const dir = spoolDir(uid);
  await makeSpoolDir(vfs, dir);
  const id = ulid();
  const path = join(dir, id);
  await onSpoolTier(config, length, (tier) =>
    vfs.create(ADMIN_ACCESS, NODE_TYPE_FILE, dir, id, {
      props: { mode: 0o600, tier },
      attrs: { name: id, ...(length === undefined ? {} : { [LENGTH_ATTR]: length }) },
    }));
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
