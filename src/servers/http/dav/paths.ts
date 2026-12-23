/**
 * WebDAV's addresses: which node a URL under a mount names, and back. Each segment is
 * percent-encoded on its own, as `/file/` URLs are.
 */

import { join } from '@std/path';
import type { Node } from '../../../vfs/mod.ts';

/** A folder shown at the top of a mount that is elsewhere in the tree. */
export type PlacedFolder = {
  /** The name it is listed under. */
  name: string;
  /** Other names that open it. */
  aliases: string[];
  /** Where it is. */
  at: string;
};

/**
 * What is served as one WebDAV tree, and under which URL. A path of the mount's, as a client names
 * it, starts at its top, `/`; `treePath` is where that is in EiN's tree.
 */
export type DavMount = {
  /** The URL path of its top, percent-encoded, without a slash at the end. */
  prefix: string;
  /** The folder its top is. */
  root: string;
  /** Folders shown at its top, each in place of anything there of the same name. */
  placed: PlacedFolder[];
  /** What it says of a node beyond WebDAV's own properties, each by `propKey`, its value written out. */
  properties?: (node: Node, path: string) => Map<string, string>;
  /** Headers on the answer to a write that made or replaced `node`. */
  writtenHeaders?: (node: Node) => Record<string, string>;
};

/** Where WebDAV serves the whole tree. */
const DAV_PREFIX = '/dav';

/** The whole tree at `/dav`: `/dav/<path>` is `/<path>`. */
export const TREE_MOUNT: DavMount = { prefix: DAV_PREFIX, root: '/', placed: [] };

/** Whether a URL path is `prefix` itself or anything under it: `/dav` and `/dav/x`, not `/davx`. */
export const isUnder = (prefix: string, pathname: string): boolean => pathname === prefix || pathname.startsWith(`${prefix}/`);

/** Whether a URL path is the whole tree's WebDAV. */
export const isDavPath = (pathname: string): boolean => isUnder(DAV_PREFIX, pathname);

/**
 * The path below `prefix` a URL path names, from `/`, or undefined when it names none: a segment
 * that does not decode, or decodes to `.`, `..`, or something holding `/` or NUL. Empty segments
 * are skipped, so `/dav`, `/dav/` and `/dav//` are all the top.
 */
export function pathUnder(prefix: string, pathname: string): string | undefined {
  if (!isUnder(prefix, pathname)) return undefined;
  const segments: string[] = [];
  for (const raw of pathname.slice(prefix.length).split('/')) {
    if (raw === '') continue;
    let segment: string;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return undefined;
    }
    if (segment === '.' || segment === '..' || segment.includes('/') || segment.includes('\0')) return undefined;
    segments.push(segment);
  }
  return `/${segments.join('/')}`;
}

/** The placed folder `path`'s first segment opens, with what is left of the path below it. */
function placedAt(mount: DavMount, path: string): { folder: PlacedFolder; below: string } | undefined {
  if (mount.placed.length === 0) return undefined;
  const [, first, ...rest] = path.split('/');
  const folder = mount.placed.find(({ name, aliases }) => name === first || aliases.includes(first));
  return folder && { folder, below: rest.join('/') };
}

/** Where in EiN's tree a path of the mount's is. */
export function treePath(mount: DavMount, path: string): string {
  const placed = placedAt(mount, path);
  const [top, below] = placed ? [placed.folder.at, placed.below] : [mount.root, path.slice(1)];
  return below === '' ? top : join(top, below);
}

/** Whether `path` is the mount's top or a folder placed there: neither is a client's to make, move or delete. */
export const isFixed = (mount: DavMount, path: string): boolean => path === '/' || placedAt(mount, path)?.below === '';

/** The URL path of a path of the mount's, as a listing's `href`; a collection's ends in `/`. */
export function davHref(mount: DavMount, path: string, collection: boolean): string {
  const encoded = path.split('/').filter((segment) => segment !== '').map(encodeURIComponent).join('/');
  const href = encoded === '' ? `${mount.prefix}/` : `${mount.prefix}/${encoded}`;
  return collection && !href.endsWith('/') ? `${href}/` : href;
}

/** Where a `Destination` header points: a path of the mount's, or why it is refused (RFC 4918's 400 and 502). */
type Destination = { path: string } | { refused: 400 | 502 };

/**
 * The path a `Destination` header names, an absolute URL or a path, read against the request's
 * URL. Its scheme and host are not compared with the request's: behind a TLS proxy the client
 * names the proxy's, and EiN is reached over plain HTTP under another. A URL outside the mount is
 * another namespace (502); one that does not parse, or names no path, is a bad request.
 */
export function destination(mount: DavMount, header: string | null, url: URL): Destination {
  if (header === null || header.trim() === '') return { refused: 400 };
  let target: URL;
  try {
    target = new URL(header.trim(), url);
  } catch {
    return { refused: 400 };
  }
  if (!isUnder(mount.prefix, target.pathname)) return { refused: 502 };
  const path = pathUnder(mount.prefix, target.pathname);
  return path === undefined ? { refused: 400 } : { path };
}
