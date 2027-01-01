/**
 * Where what has not arrived whole collects: on the fast disk, so that it reaches the safe tier in one
 * write, or on the safe tier itself when the fast disk has not the room. PostgreSQL may be on the fast
 * disk too, so `CFG_UPLOAD_RESERVE_GB` of it stays free of uploads.
 */

import { join } from '@std/path';
import { ADMIN_ACCESS } from '../../../lib/access/mod.ts';
import { Mutex } from '../../../lib/async/mod.ts';
import { nonNegativeSetting, positiveSetting, readSystemSettings } from '../../../lib/config/mod.ts';
import { sampleDisk } from '../../../lib/metrics/disk.ts';
import { UPLOAD_SPOOL_PATH } from '../../../lib/paths.ts';
import type { FileTier } from '../../../registries/file/tier.ts';
import { type Node, type NodeChildEntry, NodeNotFoundError, type NodeVFS } from '../../../vfs/mod.ts';
import { NODE_TYPE_DIRECTORY } from '../../../vfs/types/directory.ts';
import type { HttpServerConfig } from '../types.ts';

/** The attr that says how long what collects in a spool file, one piece of several too, or in a folder of pieces will be. */
export const LENGTH_ATTR = 'uploadLength';

/** The attr of a folder of pieces that says which tier they are on. */
export const TIER_ATTR = 'uploadTier';

const GB = 1024 ** 3;

/** The bytes the piece `node` takes once it has arrived; one on its way is there already, and short. */
export const pieceBytes = (node: Node): number => Math.max(Number(node.attrs.size ?? 0), Number(node.attrs[LENGTH_ATTR] ?? 0));

/** Whether something came for what collects in `node` within the last `expiresMs`, so that more may. */
export const isUnderWay = (node: Node, expiresMs: number): boolean => node.props.modtime.timestamp > Date.now() - expiresMs;

/** One choice at a time: the next counts what the one before was given. */
const choosing = new Mutex();

/** Free bytes on the fast disk; undefined when there is none beside the safe tier, or it does not say. */
async function fastDiskFree(env: Record<string, string>): Promise<number | undefined> {
  const root = env.EIN_VOLATILE_FILE_ROOT_PATH;
  if (!root || root === env.EIN_FILE_ROOT_PATH) return undefined;
  const [sample] = await sampleDisk([{ tier: 'volatile', path: root }]);
  return sample?.freeBytes;
}

const childrenOf = async (vfs: NodeVFS, path: string): Promise<NodeChildEntry[]> => {
  try {
    return await vfs.children(ADMIN_ACCESS, path, { attrs: ['size', 'upload', LENGTH_ATTR, TIER_ATTR] });
  } catch (error) {
    // Removed since its parent was listed, or nothing was ever sent
    if (error instanceof NodeNotFoundError) return [];
    throw error;
  }
};

/** The bytes still to arrive, in every account's spool, for what collects on the fast disk and has not expired after `expiresMs`. */
export async function bytesToCome(vfs: NodeVFS, expiresMs: number): Promise<number> {
  let bytes = 0;
  for (const account of await childrenOf(vfs, UPLOAD_SPOOL_PATH)) {
    const dir = join(UPLOAD_SPOOL_PATH, account.name);
    for (const { name, node } of await childrenOf(vfs, dir)) {
      if (!isUnderWay(node, expiresMs)) continue;
      if (node.type === NODE_TYPE_DIRECTORY) {
        if (node.attrs[TIER_ATTR] !== 'volatile') continue;
        const arrived = (await childrenOf(vfs, join(dir, name))).reduce((sum, piece) => sum + Number(piece.node.attrs.size ?? 0), 0);
        bytes += Math.max(0, Number(node.attrs[LENGTH_ATTR] ?? 0) - arrived);
        continue;
      }
      const upload = node.attrs.upload as { length: number; stored?: string } | undefined;
      if (node.props.tier !== 'volatile' || upload?.stored !== undefined) continue;
      bytes += Math.max(0, Number(upload?.length ?? node.attrs[LENGTH_ATTR] ?? 0) - Number(node.attrs.size ?? 0));
    }
  }
  return bytes;
}

/**
 * Choose the tier `length` bytes that are about to arrive collect on, and have `take` record it: a node
 * in the spool with its length, which the next choice counts. The fast disk is chosen when it keeps its
 * reserve once these and all that is under way have arrived; a `length` that is not known never is.
 */
export async function onSpoolTier<T>(config: Pick<HttpServerConfig, 'vfs' | 'env'>, length: number | undefined, take: (tier: FileTier) => Promise<T>): Promise<T> {
  if (length === undefined) return await take('safe');
  await choosing.acquire();
  try {
    const free = await fastDiskFree(config.env);
    if (free === undefined) return await take('safe');
    const settings = await readSystemSettings(config.vfs);
    const room = free - nonNegativeSetting(settings, 'CFG_UPLOAD_RESERVE_GB') * GB - length;
    const fits = room >= 0 && room >= await bytesToCome(config.vfs, positiveSetting(settings, 'CFG_UPLOAD_EXPIRES_HOURS') * 3600_000);
    return await take(fits ? 'volatile' : 'safe');
  } finally {
    choosing.release();
  }
}
