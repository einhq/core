/**
 * Comments: markdown files on the `db` storage tier under `<owner>/comments/<slug>`.
 * The body is the file content, the author is `props.uid` and the time
 * `props.birthtime`. Owners are any node (files, albums, people).
 *
 * The `comment` command writes them; reading is here, apart from it, because modules read
 * comments too and the module contract must not reach the exec manager.
 */

import { toText } from '@std/streams/to-text';
import { ADMIN_ACCESS, ADMIN_UID, USERS_GID } from '../access/mod.ts';
import { mergeAcl, type Mode, type ModeACL, type Ownership, type UserId } from '../mode/mod.ts';
import { COMMENTS_DIR } from './kept.ts';
import { readFormerUsers } from '../auth/former-users.ts';
import { NODE_TYPE_FILE } from '../../vfs/types/file.ts';
import type { UserAttrs } from '../../vfs/types/user.ts';
import type { VfsCommand } from '../vfs-command.ts';
import type { CommentEntry } from '../api/comments.ts';
import { USERS_PATH } from '../paths.ts';
export type { CommentEntry } from '../api/comments.ts';

export { COMMENT_MIMETYPE, COMMENTS_DIR, isComment } from './kept.ts';

/**
 * `acl`, a comment's access list, with an entry for `owner`, whose node `writer` commented on. They may be
 * outside its group, and need to write the comment for the links and the access they give what it is on
 * to reach it.
 */
export const withCommentedOwner = (acl: readonly ModeACL[], writer: UserId, owner: UserId): ModeACL[] =>
  owner === writer || owner === ADMIN_UID ? [...acl] : mergeAcl([...acl, { uid: owner, mode: 0o6 }]);

/**
 * The access of a comment `writer` makes in `folder`, the comments folder of `on`. The writer and the
 * folder's group read and write it, and so does whoever the folder's access list lets, a share link's
 * visitor among them, and the owner of `on`. Everyone else, whoever has opened some other link among
 * them, reads it only where they read the folder. So does the group `users` where the folder lets it in and
 * `on` does not, which is then in place of everyone else (`keptAccess`).
 */
export const commentAccess = (writer: UserId, on: Ownership, folder: Ownership): { mode: Mode; acl?: ModeACL[] } => {
  // A store answers a node without a list with null.
  const members = (on.acl ?? []).reduce((mode, entry) => entry.gid === USERS_GID ? mode | entry.mode : mode, 0o4);
  const given = (folder.acl ?? []).flatMap((entry) => {
    if (entry.gid !== USERS_GID) return [entry];
    const mode = entry.mode & members;
    return mode ? [{ ...entry, mode }] : [];
  });
  const acl = withCommentedOwner(given, writer, on.uid);
  return { mode: 0o660 | (folder.mode & 0o004), ...(acl.length > 0 ? { acl } : {}) };
};

type CommentAuthor = { username: string; name?: string; personPath?: string };

/**
 * The accounts of `uids`, by uid: each one's username, full name and the person it is linked to, as they
 * were for a deleted account. A uid nothing names, or every uid when the users directory cannot be read, is left out. Read as the
 * administrator, so a visitor who reads the comments sees who wrote them, and only them: the users
 * directory is for those signed in.
 */
export const commentAuthors = async (cmd: VfsCommand, uids: Iterable<number>): Promise<Map<number, CommentAuthor>> => {
  const wanted = new Set(uids);
  let users;
  try {
    users = (await cmd.sys.vfs.children<UserAttrs>(ADMIN_ACCESS, USERS_PATH)).filter((u) => wanted.has(u.node.attrs.uid));
  } catch {
    return new Map();
  }
  // The `person` link is the account's, read as the administrator; the person itself is read by
  // whoever shows it, with their own access.
  const authors = new Map<number, CommentAuthor>(
    await Promise.all(users.map(async (u) => {
      const personPath = await cmd.sys.vfs.get(ADMIN_ACCESS, `${USERS_PATH}/${u.name}/person`, { follow: false })
        .then((link) => link.props.softlink || undefined, () => undefined);
      const name = u.node.attrs.name?.trim() || undefined;
      return [u.node.attrs.uid, { username: u.name, ...(name ? { name } : {}), ...(personPath ? { personPath } : {}) }] as const;
    })),
  );
  if (authors.size === wanted.size) return authors;
  const former = await readFormerUsers(cmd.sys.vfs);
  for (const uid of wanted) {
    const user = former.get(uid);
    if (!user || authors.has(uid)) continue;
    authors.set(uid, { username: user.username, ...(user.title ? { name: user.title } : {}), ...(user.personPath ? { personPath: user.personPath } : {}) });
  }
  return authors;
};

const toMillis = (ts: number | string | undefined): number => {
  const n = Number(ts);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
};

/**
 * Read every comment on a node, oldest first. Missing `comments` directory or
 * an unreadable body yields fewer entries rather than an error — callers embed
 * this in larger read aggregates.
 */
export const readComments = async (cmd: VfsCommand, path: string): Promise<CommentEntry[]> => {
  const dir = `${path}/${COMMENTS_DIR}`;
  let children;
  try {
    children = await cmd.sys.vfs.children(cmd.access, dir);
  } catch {
    return [];
  }

  const entries: CommentEntry[] = [];

  for (const child of children) {
    if (child.node.type !== NODE_TYPE_FILE) continue;
    let body = '';
    try {
      const handle = await cmd.sys.vfs.open(cmd.access, `${dir}/${child.name}`, { mode: 'r' });
      try {
        body = await toText(handle.readable);
      } finally {
        await handle.close();
      }
    } catch {
      continue;
    }
    const uid = child.node.props.birthtime?.uid ?? child.node.props.uid;
    entries.push({ slug: child.name, body, uid, author: String(uid), createdAt: toMillis(child.node.props.birthtime?.timestamp) });
  }

  const authors = await commentAuthors(cmd, entries.map((e) => e.uid));
  for (const entry of entries) {
    const author = authors.get(entry.uid);
    if (!author) continue;
    entry.author = author.username;
    if (author.name) entry.authorName = author.name;
    if (author.personPath) entry.personPath = author.personPath;
  }

  entries.sort((a, b) => a.createdAt - b.createdAt);
  return entries;
};
