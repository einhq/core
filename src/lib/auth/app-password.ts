/**
 * App passwords: a password of its own for each app or phone an account signs in with, so none
 * of them holds the account's, and one that is lost is taken back alone. Each is the account's
 * child `.apps/<id>`, the administrator's to read, and is kept as its SHA-256 alone.
 *
 * The password is `<id>.<secret>`, so it is looked up rather than compared with each: a guess
 * costs one lookup and is held against 130 random bits. It acts as the account signs in, never
 * elevated, and is refused with the account. One made stays when the account's password changes.
 */

import { encodeHex } from '@std/encoding/hex';
import { join } from '@std/path';
import { ulid } from '@std/ulid';
import { ADMIN_ACCESS, ADMIN_UID, GUEST_UID, isLinkUid } from '../access/constants.ts';
import type { Access } from '../access/types.ts';
import { isToken, newToken, sameToken } from '../token/mod.ts';
import { NodeNotFoundError } from '../../vfs/errors.ts';
import type { NodeVFS } from '../../vfs/node-vfs.ts';
import type { Node } from '../../vfs/node.ts';
import { type AppPasswordAttrs, type AppUploads, isAppPasswordNode, NODE_TYPE_APP_PASSWORD } from '../../vfs/types/user.ts';
import { NODE_TYPE_DIRECTORY } from '../../vfs/types/directory.ts';

const APPS_DIR = '.apps';

/** A password's id, as `newAppPassword` makes it: a ULID. */
const APP_PASSWORD_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** The most app passwords an account keeps: more than anyone has apps, and a bound on what is listed. */
const MAX_APP_PASSWORDS = 100;

/** The longest a label may be. */
const MAX_APP_LABEL = 80;

/** How stale `lastUsedAt` may get, so a phone sending a thousand photos writes it a few times. */
const LAST_USE_FLOOR_MS = 5 * 60_000;

/** An app password as it is kept: its id and what its node holds. */
export type AppPasswordEntry = { id: string; attrs: AppPasswordAttrs };

const sha256 = async (text: string): Promise<string> => encodeHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));

/**
 * Whether `access` may have app passwords: an account's own sign-in. The administrator has none,
 * since each acts with no more than an account's rights, nor has the guest, a share link, or a
 * sign-in that shows things as a group.
 */
export const mayHaveAppPasswords = (access: Access): boolean => access.uid !== ADMIN_UID && access.uid !== GUEST_UID && !isLinkUid(access.uid) && access.showAs === undefined;

/** `text` as an app password's label: one line without control characters, at most `MAX_APP_LABEL` long; empty when nothing is left. */
export const appLabel = (text: string): string => [...text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim()].slice(0, MAX_APP_LABEL).join('').trim();

/** The id a password names, read from it before anything is looked up; undefined for one that is no app password. */
export const appPasswordId = (password: string): string | undefined => {
  const dot = password.indexOf('.');
  return dot > 0 && APP_PASSWORD_ID.test(password.slice(0, dot)) && isToken(password.slice(dot + 1)) ? password.slice(0, dot) : undefined;
};

/** The app password `id` of the account at `userPath`; undefined when it has none by that id. */
const readAppPassword = async (vfs: NodeVFS, userPath: string, id: string): Promise<Node<AppPasswordAttrs> | undefined> => {
  if (!APP_PASSWORD_ID.test(id)) return undefined;
  try {
    const node = await vfs.get(ADMIN_ACCESS, join(userPath, APPS_DIR, id));
    return isAppPasswordNode(node) ? node : undefined;
  } catch (error) {
    if (error instanceof NodeNotFoundError) return undefined;
    throw error;
  }
};

/** The app passwords of the account at `userPath`, the oldest first. */
export const listAppPasswords = async (vfs: NodeVFS, userPath: string): Promise<AppPasswordEntry[]> => {
  if (!await vfs.exists(ADMIN_ACCESS, join(userPath, APPS_DIR))) return [];
  const children = await vfs.children(ADMIN_ACCESS, join(userPath, APPS_DIR), { page: { limit: MAX_APP_PASSWORDS } });
  return children.flatMap(({ name, node }) => isAppPasswordNode(node) ? [{ id: name, attrs: node.attrs }] : []);
};

/**
 * A new app password for the account at `userPath`, called `label`.
 * @returns the password, which is not kept, and its entry
 * @throws when the account has `MAX_APP_PASSWORDS` already
 */
export const newAppPassword = async (
  vfs: NodeVFS,
  userPath: string,
  label: string,
  uploads?: AppUploads,
  now = Date.now(),
): Promise<{ password: string; entry: AppPasswordEntry }> => {
  if ((await listAppPasswords(vfs, userPath)).length >= MAX_APP_PASSWORDS) throw new Error(`an account has at most ${MAX_APP_PASSWORDS} app passwords; remove one first`);
  const id = ulid(now);
  const password = `${id}.${newToken()}`;
  const attrs: AppPasswordAttrs = { label, hash: await sha256(password), createdAt: now, ...(uploads ? { uploads } : {}) };
  await vfs.ensure(ADMIN_ACCESS, NODE_TYPE_DIRECTORY, userPath, APPS_DIR, { props: { mode: 0o700, tier: 'db' } });
  await vfs.create<AppPasswordAttrs>(ADMIN_ACCESS, NODE_TYPE_APP_PASSWORD, join(userPath, APPS_DIR), id, { props: { mode: 0o600, tier: 'db' }, attrs });
  return { password, entry: { id, attrs } };
};

/** Take the app password `id` back, so it signs in no more; false when the account has none by that id. */
export const removeAppPassword = async (vfs: NodeVFS, userPath: string, id: string): Promise<boolean> => {
  if (!await readAppPassword(vfs, userPath, id)) return false;
  await vfs.unlink(ADMIN_ACCESS, join(userPath, APPS_DIR, id), join(userPath, APPS_DIR));
  return true;
};

/** The app password `password` is, of the account at `userPath`; undefined when it is none of its. */
export const checkAppPassword = async (vfs: NodeVFS, userPath: string, password: string): Promise<AppPasswordEntry | undefined> => {
  const id = appPasswordId(password);
  const node = id === undefined ? undefined : await readAppPassword(vfs, userPath, id);
  return id !== undefined && node && sameToken(node.attrs.hash, await sha256(password)) ? { id, attrs: node.attrs } : undefined;
};

/** Note that `entry` was used now, from `from`, when what is noted is a few minutes old. */
export const touchAppPassword = async (vfs: NodeVFS, userPath: string, entry: AppPasswordEntry, from?: string, now = Date.now()): Promise<void> => {
  if (now - (entry.attrs.lastUsedAt ?? 0) < LAST_USE_FLOOR_MS) return;
  await vfs.update<AppPasswordAttrs>(ADMIN_ACCESS, join(userPath, APPS_DIR, entry.id), { attrs: { lastUsedAt: now, ...(from !== undefined ? { lastFrom: from } : {}) } });
};
