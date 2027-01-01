/**
 * Large files as Nextcloud's apps send them: in pieces, to `/remote.php/dav/uploads/<user>/<id>/`.
 * The app makes the folder `<id>`, puts each piece there under a number, asks which have arrived
 * when it goes on after a break, and at last moves `<id>/.file` onto the file's own path, which
 * puts the pieces together in the order of their numbers.
 *
 * The pieces collect in a folder of the account's upload spool, the administrator's alone, on the fast
 * disk where that has room for the whole file (`upload/spool-tier.ts`), and
 * count toward `CFG_UPLOAD_SPOOL_GB` with the account's other unfinished uploads; the
 * upload-reaper service removes those given up on. The whole file is then stored as a PUT of it is
 * (`store`), so its pipelines start once, on its final name.
 */

import { join } from '@std/path';
import { ADMIN_ACCESS } from '../../../lib/access/mod.ts';
import { IdLockManager } from '../../../lib/async/mod.ts';
import { type FileTier, tierOf } from '../../../registries/file/tier.ts';
import { type Node, NodeNotFoundError, type NodeVFS } from '../../../vfs/mod.ts';
import { NODE_TYPE_FILE } from '../../../vfs/types/file.ts';
import { xmlBody } from '../dav/handler.ts';
import { type DavMount, destination } from '../dav/paths.ts';
import { firstPage, propfindBody, propRequest } from '../dav/propfind.ts';
import type { DavUser } from '../dav/sign-in.ts';
import { type DavWrite, ocMtime, refuse, store } from '../dav/write.ts';
import { contentLength } from '../content-length.ts';
import type { HttpServerConfig } from '../types.ts';
import { bytesHeld, spooledBytes, spoolLimits } from '../upload/spool.ts';
import { makeSpoolDir, spoolContent, spoolDir } from '../upload/spool-dir.ts';
import { isUnderWay, LENGTH_ATTR, onSpoolTier, pieceBytes, TIER_ATTR } from '../upload/spool-tier.ts';

/** An upload's id as the apps make one: a hash or a UUID. */
const UPLOAD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** A piece's name: its number, which the apps count from 1. */
const PIECE = /^\d{1,9}$/;

/** What the pieces are moved from, all together. */
const ASSEMBLED = '.file';

/** The most pieces one upload may have. */
const MAX_PIECES = 10_000;

type Piece = {
  number: number;
  path: string;
  /** What has arrived of it. */
  size: number;
  /** What it takes once it has. */
  takes: number;
  tier: FileTier;
};

const tierOfFile = (node: Node): FileTier => tierOf({ ...node.attrs, tier: node.props.tier });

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
    .map(({ name, node }) => ({ number: Number(name), path: join(dir, name), size: Number(node.attrs.size ?? 0), takes: pieceBytes(node), tier: tierOfFile(node) }))
    .sort((a, b) => a.number - b.number);
}

const removeDir = (vfs: NodeVFS, user: DavUser, dir: string): Promise<unknown> =>
  vfs.unlink(ADMIN_ACCESS, dir, spoolDir(user.access.uid), { recursive: true }).catch((error) => {
    if (!(error instanceof NodeNotFoundError)) throw error;
  });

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

/** One piece of an upload at a time is given its place, so that each counts those before it. */
const placing = new IdLockManager();

/**
 * The tier the piece at `path` of `length` bytes collects on: the one chosen for its upload in `folder` when
 * the first piece came, for the `total` bytes the app says the file has, and again when it had been given
 * up on. A piece that is not within a total that was said has no room set aside for it, and collects on
 * the safe tier.
 */
async function pieceTier(
  config: HttpServerConfig,
  folder: Node,
  dir: string,
  path: string,
  length: number | undefined,
  total: number | undefined,
  expiresMs: number,
): Promise<FileTier> {
  const { vfs } = config;
  const others = (await readPieces(vfs, dir)).filter((piece) => piece.path !== path);
  const placed = others.reduce((sum, piece) => sum + piece.takes, 0);
  if (length === undefined || total === undefined || placed + length > total) return 'safe';
  // Pieces core up to 0.3.23 took in are on the safe tier, and their folder names none
  const chosen = (folder.attrs[TIER_ATTR] as FileTier | undefined) ?? others[0]?.tier;
  if (chosen === 'safe' || (chosen && folder.attrs[LENGTH_ATTR] === total && isUnderWay(folder, expiresMs))) return chosen;
  return await onSpoolTier(config, total - placed, async (tier) => {
    await vfs.update(ADMIN_ACCESS, dir, { attrs: { [LENGTH_ATTR]: total, [TIER_ATTR]: tier } });
    return tier;
  });
}

/** Make the file the piece `name` of `length` bytes goes into, or keep the one it is sent again for. */
async function placePiece(config: HttpServerConfig, dir: string, name: string, length: number | undefined, total: number | undefined, expiresMs: number): Promise<void> {
  const { vfs } = config;
  const path = join(dir, name);
  await placing.withLocks([dir], async () => {
    const folder = await vfs.get(ADMIN_ACCESS, dir);
    const tier = await pieceTier(config, folder, dir, path, length, total, expiresMs);
    // Written with every piece: the upload-reaper tells by the folder that the upload goes on
    await vfs.update(ADMIN_ACCESS, dir, { attrs: { [LENGTH_ATTR]: total ?? folder.attrs[LENGTH_ATTR] ?? null } });
    const attrs = { name, [LENGTH_ATTR]: length ?? null };
    const before = await nodeAt(vfs, path);
    if (before && tierOfFile(before) === tier) return void await vfs.update(ADMIN_ACCESS, path, { attrs });
    if (before) await vfs.unlink(ADMIN_ACCESS, path, dir);
    await vfs.create(ADMIN_ACCESS, NODE_TYPE_FILE, dir, name, { props: { mode: 0o600, tier }, attrs });
  });
}

/** Store one piece whole, in place of an earlier one of its number; one that breaks off leaves nothing. */
async function putPiece(config: HttpServerConfig, req: Request, user: DavUser, dir: string, name: string): Promise<Response> {
  const { vfs } = config;
  if (!PIECE.test(name)) return await refuse(req, 400, 'a piece is named by its number');
  const { maxBytes, expiresMs } = await spoolLimits(vfs);
  const length = contentLength(req.headers);
  const path = join(dir, name);
  const before = await nodeAt(vfs, path);
  const waiting = await spooledBytes(vfs, user.access.uid, expiresMs) - (before ? pieceBytes(before) : 0);
  if (waiting + (length ?? 0) > maxBytes) return await refuse(req, 507, "the account's unfinished uploads take all the room they may (CFG_UPLOAD_SPOOL_GB)");
  if (!before && (await vfs.childCount(ADMIN_ACCESS, dir, { all: true })) >= MAX_PIECES) return await refuse(req, 507, `an upload has at most ${MAX_PIECES} pieces`);

  const said = Number(req.headers.get('oc-total-length') ?? NaN);
  const total = Number.isSafeInteger(said) && said > 0 ? said : undefined;
  if (total !== undefined && total > maxBytes) return await refuse(req, 507, 'the file is larger than an account may have on its way (CFG_UPLOAD_SPOOL_GB)');
  await placePiece(config, dir, name, length, total, expiresMs);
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
 * app said the file is, and each piece as long as its node says, which a power cut can undo: pieces that
 * are not are let go, so the app, which counts on from what it finds here, starts over rather than
 * sending the same wrong end again.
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
  for (const piece of pieces) {
    // Without a length to go by, an empty one may be one a stop cut off before its first byte
    const isCutOff = piece.size === 0 && typeof total !== 'number' && (piece.takes > 0 || pieces.length > 1);
    if (!isCutOff && await bytesHeld(vfs, piece.path) === piece.size) continue;
    await removeDir(vfs, ctx.user, dir);
    return await refuse(req, 409, `piece ${piece.number} is not whole: send the file again`);
  }

  const condition = req.headers.get('if');
  const wanted = condition === null ? undefined : conditionEtag(condition);
  if (wanted === null) return await refuse(req, 412, 'an If this server does not read');
  const content = spoolContent(vfs, pieces);
  let stored: Response;
  try {
    stored = await store(ctx, req, to.path, {
      body: content.stream,
      length: size,
      writtenAt: ocMtime(req.headers),
      ifMatch: wanted,
      ifNoneMatch: req.headers.get('overwrite')?.trim().toUpperCase() === 'F' ? '*' : undefined,
    });
  } finally {
    content.close();
  }
  if (stored.ok) await removeDir(vfs, ctx.user, dir);
  return stored;
}
