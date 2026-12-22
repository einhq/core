/**
 * Former users: who a deleted account was, by its uid. Nodes' birth, change and modification uids,
 * the audit trail and the access log go on naming a uid after its account is gone, and
 * `/etc/former-users.yaml` (`FORMER_USERS_PATH`) is what still gives it a name. An entry is no
 * account: it signs in nowhere, owns nothing, is in no list of accounts, and its username is free to
 * take. So it answers only where a uid is shown, and after the accounts there are.
 *
 * `user-delete` writes the entries, and the administrator may edit them.
 */

import { parse, stringify } from '@std/yaml';
import { ADMIN_ACCESS, USERS_GID } from '../access/constants.ts';
import type { FormerUser } from '../api/users.ts';
import { FORMER_USERS_PATH } from '../paths.ts';
import { readText, writeText } from '../ssh/files.ts';
import type { NodePath } from '../../vfs/node.ts';
import type { ModuleVFS } from '../../vfs/node-vfs.ts';
import { createLogger } from '../../managers/logger/mod.ts';

const logger = createLogger('former-users');

const HEADER = `# Former users, by uid: whose name is shown on what a deleted account made.
# user-delete adds to this file. Remove an entry to forget the name; the number is shown instead.
`;

/** The signed-in read it, as they do the accounts; only the administrator writes it. */
const FILE_MODE = 0o640;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const textOf = (value: unknown): string | undefined => typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;

/** The entries of the file's text; throws when it is no mapping. An entry without a uid or a username is left out. */
const parseFormerUsers = (text: string): Map<number, FormerUser> => {
  const former = new Map<number, FormerUser>();
  const doc = parse(text);
  if (doc === null || doc === undefined) return former;
  if (!isRecord(doc)) throw new Error('not a mapping of uids');
  for (const [key, value] of Object.entries(doc)) {
    const uid = /^\d+$/.test(key) ? Number(key) : undefined;
    const username = isRecord(value) ? textOf(value.username) : undefined;
    if (uid === undefined || !isRecord(value) || !username) continue;
    const title = textOf(value.name);
    const personPath = textOf(value.person);
    former.set(uid, { uid, username, ...(title ? { title } : {}), ...(personPath ? { personPath } : {}) });
  }
  return former;
};

/**
 * Every former user, by uid. Read as the administrator, for a command that shows the names of those
 * who made what its caller may see. None when there is no file, or when it cannot be read.
 */
export const readFormerUsers = async (vfs: ModuleVFS): Promise<Map<number, FormerUser>> => {
  try {
    return parseFormerUsers(await readText(vfs, ADMIN_ACCESS, FORMER_USERS_PATH) ?? '');
  } catch (error) {
    logger.warn(`${FORMER_USERS_PATH}: ${error instanceof Error ? error.message : String(error)}`);
    return new Map();
  }
};

/** The last write under way: each reads the file the one before it wrote. */
let writing: Promise<unknown> = Promise.resolve();

/**
 * Read the entries and, when `change` says there is something to write, write them back; one write at
 * a time. Throws, writing nothing, when the file there cannot be read.
 */
const changeFormerUsers = (vfs: ModuleVFS, change: (former: Map<number, FormerUser>) => boolean): Promise<void> => {
  const write = writing.then(async () => {
    const former = parseFormerUsers(await readText(vfs, ADMIN_ACCESS, FORMER_USERS_PATH) ?? '');
    if (!change(former)) return;
    const entries = [...former.values()].sort((a, b) => a.uid - b.uid).map(({ uid, username, title, personPath }) =>
      [uid, { username, ...(title ? { name: title } : {}), ...(personPath ? { person: personPath } : {}) }] as const
    );
    await writeText(vfs, { ...ADMIN_ACCESS, gid: USERS_GID }, FORMER_USERS_PATH, HEADER + stringify(Object.fromEntries(entries)), FILE_MODE);
  });
  writing = write.catch(() => {});
  return write;
};

/** Keep `user`, in the place of an entry with the same uid. */
export const recordFormerUser = (vfs: ModuleVFS, user: FormerUser): Promise<void> =>
  changeFormerUsers(vfs, (former) => {
    former.set(user.uid, user);
    return true;
  });

/**
 * The person at `from` is now at `to`: the entries that name them follow, as softlinks follow a move.
 * Written as the administrator, whoever moved the person. Answers how many there were.
 */
export const repointFormerUsers = async (vfs: ModuleVFS, from: NodePath, to: NodePath): Promise<number> => {
  let moved = 0;
  await changeFormerUsers(vfs, (former) => {
    for (const user of former.values()) {
      if (user.personPath !== from) continue;
      user.personPath = to;
      moved++;
    }
    return moved > 0;
  });
  return moved;
};
