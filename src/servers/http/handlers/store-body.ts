import { basename } from '@std/path';
import { Access, ADMIN_ACCESS } from '../../../lib/access/mod.ts';
import { createFileAttrsCollector } from '../../../lib/media/file-attrs.ts';
import { FileAttrs, NODE_TYPE_FILE } from '../../../vfs/types/file.ts';
import { freezesUpload } from '../../../lib/media/frozen-uploads.ts';
import { HttpServerConfig } from '../types.ts';
import { holdBody } from '../upload/spool-dir.ts';
import { fileBody } from './file-body.ts';

/**
 * Whether the node at `vfsPath` is a file that has content, which a body cut short would destroy.
 * @throws when `access` may not write it, or it is frozen
 */
async function hasContent(config: HttpServerConfig, access: Access, vfsPath: string): Promise<boolean> {
  // Only its type is looked at, which a writer who may not read the file needs too.
  const { type } = await config.vfs.get(ADMIN_ACCESS, vfsPath);
  if (type !== NODE_TYPE_FILE) return false;
  const handle = await config.vfs.open(access, vfsPath, { mode: 'a' });
  try {
    return await handle.size() > 0;
  } finally {
    await handle.close();
  }
}

/**
 * Store an uploaded body in the existing file node at `vfsPath`, replacing its bytes, and
 * record the mimetype read on the way through; the write itself records size and sha256. A type
 * `/etc/frozen-uploads` lists is frozen once it is stored.
 *
 * A file that has content keeps it until the whole body has arrived: the body collects in the
 * upload spool first, so one that breaks off changes nothing. An empty file is written as the
 * body arrives.
 * @returns the node's attrs after the write
 */
export async function storeBody(
  config: HttpServerConfig,
  access: Access,
  vfsPath: string,
  body: ReadableStream<Uint8Array> | null,
): Promise<FileAttrs> {
  if (!body || !await hasContent(config, access, vfsPath)) return await writeBody(config, access, vfsPath, body);

  const held = await holdBody(config.vfs, access.uid, body);
  try {
    const handle = await config.vfs.open(ADMIN_ACCESS, held.path, { mode: 'r' });
    try {
      return await writeBody(config, access, vfsPath, fileBody(handle, held.size, new AbortController().signal));
    } finally {
      await handle.close();
    }
  } finally {
    await held.drop();
  }
}

/** Stream `body` over the file at `vfsPath` and record its type. */
async function writeBody(
  config: HttpServerConfig,
  access: Access,
  vfsPath: string,
  body: ReadableStream<Uint8Array> | null,
): Promise<FileAttrs> {
  const fh = await config.vfs.open(access, vfsPath, { mode: 'w' });
  const collector = createFileAttrsCollector(basename(vfsPath));

  try {
    if (body) await body.pipeThrough(collector.stream).pipeTo(fh.writable);
  } finally {
    await fh.close();
  }

  const computed = await collector.finalize();
  const attrs = await freezesUpload(config.vfs, computed.mimetype) ? { ...computed, frozen: true } : computed;

  const node = await config.vfs.update<FileAttrs>(access, vfsPath, { attrs });
  return node.attrs;
}
