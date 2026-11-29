/**
 * The socket nodes a share link's visitor connects to (`share-link create --sockets`): which link a
 * connection is opened through, with whose access, and ending them when the link is turned off.
 *
 * A link writes nothing, but one made with `--sockets` lets whoever holds it connect to a socket node
 * under what it opens, so they take part in something live there, a game's server. The connection
 * is opened with the link's creator's access as it is then, so it never reaches more than the
 * creator does, and stops with the creator's account; the listener is told the link it came through.
 */

import { join } from '@std/path';
import { ADMIN_ACCESS } from '../access/constants.ts';
import type { Access } from '../access/types.ts';
import { accessOfUid } from '../auth/member-gids.ts';
import { LINKS_PATH } from '../paths.ts';
import type { NodeVFS } from '../../vfs/node-vfs.ts';
import type { Node } from '../../vfs/node.ts';
import { isShareLinkNode, type ShareLinkAttrs } from '../../vfs/types/share-link.ts';

/** A link's record by its id, read as the administrator; undefined when there is none. */
export const readLinkRecord = async (vfs: NodeVFS, id: string): Promise<Node<ShareLinkAttrs> | undefined> => {
  if (!/^[0-9a-f]{16}$/.test(id)) return undefined;
  const node = await vfs.get<ShareLinkAttrs>(ADMIN_ACCESS, join(LINKS_PATH, id)).catch(() => undefined);
  return node && isShareLinkNode(node) ? node : undefined;
};

/** Whether a link's time is up at `now`. */
export const isLinkExpired = (link: ShareLinkAttrs, now = Date.now()): boolean => link.expiresAt !== undefined && link.expiresAt <= now;

/**
 * The access a socket node under the link `id` is connected to with: its creator's, marked as the
 * link's (`Access.viaLink`), and the paths the node it opens is at. Undefined when the link is gone,
 * expired or not made with `--sockets`, or its creator has no active account.
 */
export const linkSocketAccess = async (vfs: NodeVFS, id: string, now = Date.now()): Promise<{ access: Access; opens: string[]; expiresAt?: number } | undefined> => {
  const record = await readLinkRecord(vfs, id);
  if (!record || record.attrs.sockets !== true || isLinkExpired(record.attrs, now)) return undefined;
  const access = await accessOfUid(vfs, record.attrs.createdBy);
  if (!access) return undefined;
  const opens = (await vfs.resolveIdPaths(ADMIN_ACCESS, [record.attrs.target])).get(record.attrs.target) ?? [];
  return { access: { ...access, viaLink: id }, opens, ...(record.attrs.expiresAt !== undefined ? { expiresAt: record.attrs.expiresAt } : {}) };
};

/** How each open socket a link's visitor connected is ended, by the link's id. */
const openSockets = new Map<string, Set<(reason: string) => void>>();

/** Keep `end` as how a socket the link `id` opened is ended, until the answer is called. */
export const holdLinkSocket = (id: string, end: (reason: string) => void): () => void => {
  const ends = openSockets.get(id) ?? new Set();
  ends.add(end);
  openSockets.set(id, ends);
  return () => {
    ends.delete(end);
    if (ends.size === 0 && openSockets.get(id) === ends) openSockets.delete(id);
  };
};

/** End every socket the link `id` opened: it was turned off. */
export const endLinkSockets = (id: string, reason = 'the link was turned off'): void => {
  for (const end of [...openSockets.get(id) ?? []]) end(reason);
};
