/**
 * Large files as Nextcloud's apps send them: in pieces, to `/remote.php/dav/uploads/<user>/<id>/`.
 * The app makes the folder `<id>`, puts each piece there under a number, asks which have arrived
 * when it goes on after a break, and at last moves `<id>/.file` onto the file's own path, which
 * puts the pieces together in the order of their numbers.
 *
 * The pieces collect in a folder of the account's upload spool, the administrator's alone, and
 * count toward `CFG_UPLOAD_SPOOL_GB` with the account's other unfinished uploads; the
 * upload-reaper service removes those given up on. The whole file is then stored as a PUT of it is
 * (`store`), so its pipelines start once, on its final name.
 */

import { join } from '@std/path';
import { ADMIN_ACCESS } from '../../../lib/access/mod.ts';
import { type Node, NodeNotFoundError, type NodeVFS } from '../../../vfs/mod.ts';
import { NODE_TYPE_FILE } from '../../../vfs/types/file.ts';
import { xmlBody } from '../dav/handler.ts';
import { type DavMount, destination } from '../dav/paths.ts';
import { firstPage, propfindBody, propRequest } from '../dav/propfind.ts';
import type { DavUser } from '../dav/sign-in.ts';
import { type DavWrite, ocMtime, refuse, store } from '../dav/write.ts';
import { fileBody } from '../handlers/file-body.ts';
import type { HttpServerConfig } from '../types.ts';
import { spooledBytes, spoolLimits } from '../upload/spool.ts';
import { makeSpoolDir, spoolDir } from '../upload/spool-dir.ts';

/** An upload's id as the apps make one: a hash or a UUID. */
const UPLOAD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** A piece's name: its number, which the apps count from 1. */
const PIECE = /^\d{1,9}$/;

/** What the pieces are moved from, all together. */
const ASSEMBLED = '.file';

/** The attr on an upload's folder that holds how long the whole file is, as the app said with each piece. */
const LENGTH_ATTR = 'uploadLength';

/** The most pieces one upload may have. */
const MAX_PIECES = 10_000;

type Piece = { number: number; path: string; size: number };

/**
 * The folder the pieces of the upload `id` collect in. An app password's uploads are apart from
 * another's: the apps name an upload after the file's content, and two phones may hold the same file.
 */
const piecesDir = (user: DavUser, id: string): string => join(spoolDir(user.access.uid), `pieces-${user.app?.id ?? 'account'}-${id}`);

const nodeAt = (vfs: NodeVFS, path: string): Promise<Node | undefined> =>
  vfs.get(ADMIN_ACCESS, path).catch((error) => {
    if (error instanceof NodeNotFoundError) return undefined;
    throw error;
  });

/** The pieces that have arrived in `dir`, by their numbers. */
async function readPieces(vfs: NodeVFS, dir: string): Promise<Piece[]> {
  const children = await vfs.children(ADMIN_ACCESS, dir, { page: { limit: MAX_PIECES + 1 } });
  return children
    .filter(({ name, node }) => PIECE.test(name) && node.type === NODE_TYPE_FILE)
    .map(({ name, node }) => ({ number: Number(name), path: join(dir, name), size: Number(node.attrs.size ?? 0) }))
    .sort((a, b) => a.number - b.number);
}

const removeDir = (vfs: NodeVFS, user: DavUser, dir: string): Promise<unknown> =>
  vfs.unlink(ADMIN_ACCESS, dir, spoolDir(user.access.uid), { recursive: true }).catch((error) => {
    if (!(error instanceof NodeNotFoundError)) throw error;
  });

/** The bytes of `pieces`, one after the other, each opened when its turn comes. */
function joined(vfs: NodeVFS, pieces: Piece[]): ReadableStream<Uint8Array> {
  const signal = new AbortController().signal;
  let next = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        if (!reader) {
          const piece = pieces[next++];
          if (!piece) return controller.close();
          reader = fileBody(await vfs.open(ADMIN_ACCESS, piece.path, { mode: 'r' }), piece.size, signal).getReader();
        }
        const { done, value } = await reader.read();
        if (!done) return controller.enqueue(value);
        reader = undefined;
      }
    },
    cancel: async (reason) => await reader?.cancel(reason),
  });
}

/** The ETag the app for iPhone wants the file it replaces to have, from `If: <file> (["etag"])`; null for an `If` that asks something else. */
export function conditionEtag(header: string): string | null {
  return /^\s*(?:<[^>]*>\s*)?\(\s*\[\s*("[^"]*")\s*\]\s*\)\s*$/.exec(header)?.[1] ?? null;
}

/** Answer a request for `rest`, the path below the account's uploads: `/<id>` or `/<id>/<piece>`. */
export async function handleUploads(config: HttpServerConfig, req: Request, url: URL, user: DavUser, prefix: string, rest: string, files: DavMount): Promise<Response> {
  const { vfs } = config;
  const [, id = '', name = '', ...more] = rest.split('/');
  if (!UPLOAD_ID.test(id) || more.length > 0) return await refuse(req, 404, 'no such upload');
  const dir = piecesDir(user, id);
  const folder = await nodeAt(vfs, dir);

  if (name === '') {
    switch (req.method) {
      case 'MKCOL': {
        if (folder) return await refuse(req, 405, 'the upload is there already');
        await req.body?.cancel().catch(() => {});
        await makeSpoolDir(vfs, dir);
        return new Response(null, { status: 201, headers: files.writtenHeaders?.(await vfs.get(ADMIN_ACCESS, dir)) });
      }
      case 'PROPFIND': {
        const request = propRequest(await xmlBody(req));
        if (!folder) return await refuse(req, 404, 'no such upload');
        const mount: DavMount = { prefix: `${prefix}/${id}`, root: dir, placed: [] };
        const first = req.headers.get('depth')?.trim() === '0' ? undefined : await firstPage(vfs, ADMIN_ACCESS, dir);
        return new Response(propfindBody(vfs, ADMIN_ACCESS, mount, '/', folder, request, first), {
          status: 207,
          headers: { 'Content-Type': 'application/xml; charset=utf-8' },
        });
      }
      case 'DELETE':
        await req.body?.cancel().catch(() => {});
        if (folder) await removeDir(vfs, user, dir);
        return new Response(null, { status: 204 });
      default:
        return await refuse(req, 405, `${req.method} is not served here`);
    }
  }

  if (!folder) return await refuse(req, 404, 'no such upload');
  if (req.method === 'PUT') return await putPiece(config, req, user, dir, name);
  if (req.method === 'MOVE' && name === ASSEMBLED) return await assemble({ config, mount: files, user }, req, url, dir, folder);
  return await refuse(req, 405, `${req.method} is not served here`);
}

/** Store one piece whole, in place of an earlier one of its number; one that breaks off leaves nothing. */
async function putPiece(config: HttpServerConfig, req: Request, user: DavUser, dir: string, name: string): Promise<Response> {
  const { vfs } = config;
  if (!PIECE.test(name)) return await refuse(req, 400, 'a piece is named by its number');
  const { maxBytes, expiresMs } = await spoolLimits(vfs);
  const length = Number(req.headers.get('content-length') ?? '0');
  const path = join(dir, name);
  const before = await nodeAt(vfs, path);
  const waiting = await spooledBytes(vfs, user.access.uid, expiresMs) - Number(before?.attrs.size ?? 0);
  if (waiting + length > maxBytes) return await refuse(req, 507, "the account's unfinished uploads take all the room they may (CFG_UPLOAD_SPOOL_GB)");
  if (!before && (await vfs.childCount(ADMIN_ACCESS, dir, { all: true })) >= MAX_PIECES) return await refuse(req, 507, `an upload has at most ${MAX_PIECES} pieces`);

  const total = Number(req.headers.get('oc-total-length') ?? NaN);
  if (Number.isSafeInteger(total) && total > 0) await vfs.update(ADMIN_ACCESS, dir, { attrs: { [LENGTH_ATTR]: total } });
  if (!before) await vfs.create(ADMIN_ACCESS, NODE_TYPE_FILE, dir, name, { props: { mode: 0o600 }, attrs: { name } });
  try {
    const handle = await vfs.open(ADMIN_ACCESS, path, { mode: 'w' });
    try {
      if (req.body) await req.body.pipeTo(handle.writable);
    } finally {
      await handle.close();
    }
  } catch {
    // The app sends the piece again; half of one must not be counted as arrived.
    await vfs.unlink(ADMIN_ACCESS, path, dir).catch(() => {});
    return new Response('the piece broke off before its end\n', { status: 400 });
  }
  return new Response(null, { status: before ? 204 : 201 });
}

/**
 * Put the pieces together as the file the `Destination` names. What arrived must be as long as the
 * app said the file is: pieces that are not are let go, so the app, which counts on from what it
 * finds here, starts over rather than sending the same wrong end again.
 */
async function assemble(ctx: DavWrite, req: Request, url: URL, dir: string, folder: Node): Promise<Response> {
  const { vfs } = ctx.config;
  const to = destination(ctx.mount, req.headers.get('destination'), url);
  if ('refused' in to) return await refuse(req, to.refused, "an upload's Destination is a path of the account's files");
  const pieces = await readPieces(vfs, dir);
  const size = pieces.reduce((sum, piece) => sum + piece.size, 0);
  const total = folder.attrs[LENGTH_ATTR];
  if (pieces.length === 0 || (typeof total === 'number' && total !== size)) {
    await removeDir(vfs, ctx.user, dir);
    return await refuse(req, 409, `the pieces are ${size} bytes together, not the ${total ?? 'whole'} of the file: send it again`);
  }

  const condition = req.headers.get('if');
  const wanted = condition === null ? undefined : conditionEtag(condition);
  if (wanted === null) return await refuse(req, 412, 'an If this server does not read');
  const stored = await store(ctx, req, to.path, {
    body: joined(vfs, pieces),
    length: size,
    writtenAt: ocMtime(req.headers),
    ifMatch: wanted,
    ifNoneMatch: req.headers.get('overwrite')?.trim().toUpperCase() === 'F' ? '*' : undefined,
  });
  if (stored.ok) await removeDir(vfs, ctx.user, dir);
  return stored;
}
