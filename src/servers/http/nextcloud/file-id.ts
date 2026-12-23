/**
 * The numbers Nextcloud's apps know files by. Its server numbers each file, the apps keep the
 * number (Android's as a 64-bit integer) and ask for a file's picture by it alone; EiN's node ids
 * are ULIDs, 128 bits.
 *
 * A file's number is the start of its ULID: the milliseconds, and the first 20 of its random
 * bits, 63 bits in all until the year 2248. So nothing is kept to find the node again: the ids
 * that begin so lie together, and two that share one were made in the same millisecond.
 */

import type { Access } from '../../../lib/access/mod.ts';
import type { NodeId, NodeQueryEntry, NodeVFS } from '../../../vfs/mod.ts';
import { NODE_TYPE_FILE } from '../../../vfs/types/file.ts';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** The characters of a ULID a number holds: ten of its time and four random ones. */
const KEPT = 14;

const ULID_LENGTH = 26;

const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/** The most a number may be, a signed 64-bit integer's. */
const MAX_FILE_ID = (1n << 63n) - 1n;

/** What every EiN's `oc:id` ends in, where a Nextcloud server has its own instance's id after `oc`. */
const INSTANCE = 'ocein';

/**
 * The number of the node `id`, as its digits. A node of a mounted folder has an id that is no ULID:
 * its number is a hash of the id, which finds no node again, so such a file has no picture.
 */
export function fileIdOf(id: NodeId): string {
  let bits = 0n;
  if (ULID.test(id)) {
    for (const char of id.slice(0, KEPT)) bits = (bits << 5n) | BigInt(CROCKFORD.indexOf(char));
    if (bits <= MAX_FILE_ID) return bits.toString();
  }
  // FNV-1a.
  bits = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(id)) bits = BigInt.asUintN(64, (bits ^ BigInt(byte)) * 0x100000001b3n);
  return (bits >> 1n).toString();
}

/** A node's `oc:id`: its number and the instance's id, which the app for iPhone takes apart again at `oc`. */
export const ocIdOf = (id: NodeId): string => `${fileIdOf(id).padStart(8, '0')}${INSTANCE}`;

/** The start of the ULIDs a number stands for; undefined for what is no number of a file. */
export function idPrefixOf(fileId: string): string | undefined {
  if (!/^\d{1,19}$/.test(fileId)) return undefined;
  let bits = BigInt(fileId);
  if (bits <= 0n || bits > MAX_FILE_ID) return undefined;
  let prefix = '';
  for (let i = 0; i < KEPT; i++) {
    prefix = CROCKFORD[Number(bits & 31n)] + prefix;
    bits >>= 5n;
  }
  return prefix;
}

/** The file a number stands for, among those `access` may read; undefined when there is none, or two. */
export async function fileByFileId(vfs: NodeVFS, access: Access, fileId: string): Promise<NodeQueryEntry | undefined> {
  const prefix = idPrefixOf(fileId);
  if (prefix === undefined) return undefined;
  const found = await vfs.query(access, { types: [NODE_TYPE_FILE], after: { value: null, id: prefix.padEnd(ULID_LENGTH, '0') }, limit: 2 });
  const ours = found.filter((entry) => entry.id.startsWith(prefix));
  return ours.length === 1 ? ours[0] : undefined;
}
