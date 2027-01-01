import { basename } from '@std/path';
import { Access, ADMIN_ACCESS } from '../../../lib/access/mod.ts';
import { createFileAttrsCollector } from '../../../lib/media/file-attrs.ts';
import { FileAttrs, NODE_TYPE_FILE } from '../../../vfs/types/file.ts';
import { freezesUpload } from '../../../lib/media/frozen-uploads.ts';
import { HttpServerConfig } from '../types.ts';
import { holdBody, spoolContent } from '../upload/spool-dir.ts';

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
 * A file that has content keeps it until the whole body has arrived and is in its place: the body
 * collects in the upload spool first and then replaces the content in one step (`NodeVFS.replace`), so
 * neither one that breaks off nor a stop leaves a part of it. An empty file is written as the body
 * arrives.
 *
 * The bytes are on the disk itself when this returns, so a sender may delete its own copy once it is
 * told that the file is stored. A disk that does not take them is an error.
 * @param length how many bytes `body` has, when that is known
 * @returns the node's attrs after the write
 */
export async function storeBody(
  config: HttpServerConfig,
  access: Access,
  vfsPath: string,
  body: ReadableStream<Uint8Array> | null,
  length?: number,
): Promise<FileAttrs> {
  if (!body || !await hasContent(config, access, vfsPath)) return await writeBody(config, access, vfsPath, body);

  const held = await holdBody(config, access.uid, body, length);
  try {
    const content = spoolContent(config.vfs, [held]);
    try {
      return await describe(config, access, vfsPath, (through) => config.vfs.replace(access, vfsPath, content.stream.pipeThrough(through)));
    } finally {
      content.close();
    }
  } finally {
    await held.drop();
  }
}

/** Stream `body` into the empty file at `vfsPath`, or empty it with none, and record its type. */
async function writeBody(
  config: HttpServerConfig,
  access: Access,
  vfsPath: string,
  body: ReadableStream<Uint8Array> | null,
): Promise<FileAttrs> {
  return await describe(config, access, vfsPath, async (through) => {
    const fh = await config.vfs.open(access, vfsPath, { mode: 'w' });
    try {
      if (body) await body.pipeThrough(through).pipeTo(fh.writable);
      await fh.sync();
    } finally {
      await fh.close();
    }
  });
}

/**
 * Run `store`, which passes what it writes to the file at `vfsPath` through the stream it is given,
 * and record the type read on the way.
 */
async function describe(
  config: HttpServerConfig,
  access: Access,
  vfsPath: string,
  store: (through: TransformStream<Uint8Array, Uint8Array>) => Promise<void>,
): Promise<FileAttrs> {
  const collector = createFileAttrsCollector(basename(vfsPath));
  await store(collector.stream);
  const computed = await collector.finalize();
  const attrs = await freezesUpload(config.vfs, computed.mimetype) ? { ...computed, frozen: true } : computed;

  const node = await config.vfs.update<FileAttrs>(access, vfsPath, { attrs });
  return node.attrs;
}
