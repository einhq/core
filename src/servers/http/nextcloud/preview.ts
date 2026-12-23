/**
 * The picture of a file Nextcloud's apps show in a list, `/index.php/core/preview?fileId=…&x=…&y=…`:
 * the rendition the media pipelines made of it that comes nearest to the size asked for.
 */

import { join } from '@std/path';
import { imageFileName, type ImageRendition, imageRolesOf } from '../../../lib/api/renditions.ts';
import { readRenditionTable } from '../../../lib/media/renditions.ts';
import { refuse } from '../dav/write.ts';
import type { DavUser } from '../dav/sign-in.ts';
import { serveFile } from '../handlers/get-file.ts';
import type { HttpServerConfig } from '../types.ts';
import { fileByFileId } from './file-id.ts';

/** The size taken when an app names none. */
const DEFAULT_SIZE = 256;

/**
 * `renditions` in the order to try them for a picture `wanted` pixels on its longer side: the
 * smallest that reaches it and the ones above, then the largest below it. One that crops comes
 * into it only when `crops`: the app asked for a square.
 */
export function byFit(renditions: ImageRendition[], wanted: number, crops: boolean): ImageRendition[] {
  const side = (rendition: ImageRendition) => Math.max(rendition.width, rendition.height);
  const usable = renditions.filter((rendition) => rendition.fit === 'contain' || crops).sort((a, b) => side(a) - side(b));
  return [...usable.filter((rendition) => side(rendition) >= wanted), ...usable.filter((rendition) => side(rendition) < wanted).reverse()];
}

export async function handlePreview(config: HttpServerConfig, req: Request, url: URL, user: DavUser): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return await refuse(req, 405, 'a preview is read');
  const file = await fileByFileId(config.vfs, user.access, url.searchParams.get('fileId') ?? '');
  const mimetype = file?.node.attrs.mimetype;
  const kind = typeof mimetype !== 'string' ? undefined : mimetype.startsWith('image/') ? 'photo' : mimetype.startsWith('video/') ? 'video' : undefined;
  if (!file || !kind) return await refuse(req, 404, 'no preview');

  const { table } = await readRenditionTable(config.vfs);
  const asked = Math.max(Number(url.searchParams.get('x')) || 0, Number(url.searchParams.get('y')) || 0);
  const crops = ['0', 'false'].includes(url.searchParams.get('a') ?? '0');
  for (const rendition of byFit(imageRolesOf(table, kind).map((role) => table.image[role]), asked > 0 ? asked : DEFAULT_SIZE, crops)) {
    const path = join(file.absPath, 'thumbnails', imageFileName(rendition));
    if (!await config.vfs.exists(user.access, path)) continue;
    const answer = await serveFile(config, req, path, user.access, new Headers(), {});
    if (answer.status !== 404) return answer;
    await answer.body?.cancel();
  }
  return await refuse(req, 404, 'no preview');
}
