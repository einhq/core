/**
 * An account's files as Nextcloud's apps see them, `/remote.php/dav/files/<user>/`: its home, with
 * the folder a phone uploads its photos into (`AppUploads`) shown at the top under the name the
 * app gives it, and with the properties the apps ask for beyond WebDAV's.
 */

import { dirname } from '@std/path';
import { verifyAccess } from '../../../lib/access/mod.ts';
import { contentTime } from '../../../vfs/types/file.ts';
import { NODE_TYPE_DIRECTORY } from '../../../vfs/types/directory.ts';
import { type Node, NodeAlreadyExistsError, type NodeVFS } from '../../../vfs/mod.ts';
import { isClientFile } from '../../client-files.ts';
import { type DavMount, isFixed, type PlacedFolder, treePath } from '../dav/paths.ts';
import { etagOf } from '../dav/propfind.ts';
import type { DavUser } from '../dav/sign-in.ts';
import { DAV_NS, NC_NS, OC_NS, propKey, xmlEscape } from '../dav/xml.ts';
import { fileIdOf, ocIdOf } from './file-id.ts';

/** Whether a file has a picture to show for it: what the media pipelines make renditions of. */
const mayHavePicture = (mimetype: unknown): boolean => typeof mimetype === 'string' && /^(image|video)\//.test(mimetype);

const seconds = (ms: number): string => String(Math.floor(ms / 1000));

/**
 * What the account may do with a node, in Nextcloud's letters: G read, N rename, V move, D delete,
 * W write over, C and K make files and folders in it. An upload that is frozen has no W.
 */
function permissions(user: DavUser, node: Node, fixed: boolean): string {
  const writes = verifyAccess(user.access, node.props, 'w');
  const moves = writes && !fixed ? 'DNV' : '';
  if (!isClientFile(node)) return `G${moves}${writes ? 'CK' : ''}`;
  return `G${moves}${writes && node.attrs.frozen !== true ? 'W' : ''}`;
}

/**
 * The folder `user`'s phone uploads into, as the mount places it; none when the app has none of its
 * own or the folder is gone. The app then makes one of that name in the home, and no photo is lost.
 */
async function uploadFolder(vfs: NodeVFS, user: DavUser): Promise<PlacedFolder[]> {
  const uploads = user.app?.uploads;
  if (!uploads || uploads.names.length === 0) return [];
  const node = await vfs.get(user.access, uploads.path).catch(() => undefined);
  const [name, ...aliases] = uploads.names;
  return node && !isClientFile(node) ? [{ name, aliases, at: uploads.path }] : [];
}

/** `user`'s files, served under the URL path `prefix`. */
export async function filesMount(vfs: NodeVFS, user: DavUser, prefix: string): Promise<DavMount> {
  // The apps list a folder again only when its ETag changed, and EiN has none that says so: each
  // answer has one of its own, so each asks again.
  const folderEtag = `"${crypto.randomUUID()}"`;
  const mount: DavMount = {
    prefix,
    root: user.home,
    placed: await uploadFolder(vfs, user),
    properties: (node, path) => {
      const file = isClientFile(node);
      const props = new Map<string, string>();
      const set = (ns: string, name: string, value: string) => props.set(propKey({ ns, name }), xmlEscape(value));
      set(OC_NS, 'id', ocIdOf(node.id));
      set(OC_NS, 'fileid', fileIdOf(node.id));
      set(OC_NS, 'permissions', permissions(user, node, isFixed(mount, path)));
      set(OC_NS, 'favorite', '0');
      set(OC_NS, 'owner-id', user.username);
      set(OC_NS, 'owner-display-name', user.username);
      set(NC_NS, 'is-encrypted', '0');
      set(NC_NS, 'has-preview', String(file && mayHavePicture(node.attrs.mimetype)));
      set(NC_NS, 'upload_time', seconds(node.props.birthtime?.timestamp ?? 0));
      if (file) {
        set(OC_NS, 'size', String(typeof node.attrs.size === 'number' ? node.attrs.size : 0));
        set(NC_NS, 'creation_time', seconds(contentTime(node)));
      } else {
        set(DAV_NS, 'getetag', folderEtag);
      }
      return props;
    },
    writtenHeaders: (node) => {
      const etag = isClientFile(node) ? etagOf(node.attrs) : folderEtag;
      return { 'OC-FileId': ocIdOf(node.id), ...(etag ? { 'OC-ETag': etag, ETag: etag } : {}) };
    },
  };
  return mount;
}

/** Make the folders `path` is to be in that are not there yet, as `user`; for an app that leaves them to the server. */
export async function makeParents(vfs: NodeVFS, user: DavUser, mount: DavMount, path: string): Promise<void> {
  const parent = dirname(path);
  if (isFixed(mount, parent) || await vfs.exists(user.access, treePath(mount, parent))) return;
  await makeParents(vfs, user, mount, parent);
  const at = treePath(mount, parent);
  await vfs.create(user.access, NODE_TYPE_DIRECTORY, dirname(at), at.slice(at.lastIndexOf('/') + 1)).catch((error) => {
    // Another upload into the same new folder made it first.
    if (!(error instanceof NodeAlreadyExistsError)) throw error;
  });
}
