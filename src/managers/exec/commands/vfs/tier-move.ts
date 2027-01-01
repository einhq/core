import { basename, dirname, resolve } from '@std/path';
import type { TierMoved } from '../../../../lib/api/mod.ts';
import { isAdmin } from '../../../../lib/access/mod.ts';
import { parseArgs } from '../../../../lib/args/mod.ts';
import { COMMENT_MIMETYPE, COMMENTS_DIR } from '../../../../lib/comments/mod.ts';
import { sampleDisk } from '../../../../lib/metrics/disk.ts';
import { humanizeSize } from '../../../../lib/utils/humanize-size.ts';
import { FILE_TIERS, type FileTier, tierName, tierOf } from '../../../../registries/file/tier.ts';
import { ResourceNotFoundError } from '../../../../registries/types.ts';
import { NodeBytesHeldError, NodeNotFoundError } from '../../../../vfs/errors.ts';
import type { Node, NodeId } from '../../../../vfs/mod.ts';
import { type FileAttrs, NODE_TYPE_FILE } from '../../../../vfs/types/file.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';
import { SPACE_FACTOR } from '../node/expand.ts';

const TIERS = Object.keys(FILE_TIERS) as FileTier[];

/** Files one query page returns. */
const PAGE = 1000;

/** A file to move, as it was when it was found. */
type Found = { path: string; size: number; tier: FileTier; isCommentLike: boolean };

const foundAt = (path: string, node: Node): Found => ({
  path,
  size: Number((node.attrs as Partial<FileAttrs>).size ?? 0),
  tier: tierOf({ ...node.attrs, tier: node.props.tier }),
  isCommentLike: basename(dirname(path)) === COMMENTS_DIR && (node.attrs as Partial<FileAttrs>).mimetype === COMMENT_MIMETYPE,
});

/**
 * Why `files` do not fit on the tier `to`, or undefined when they do. Between two tiers on one filesystem
 * a file takes the room it leaves, so only the largest has to fit. The database's disk is not known here.
 */
const spaceRefusal = async (cmd: Command, files: Found[], to: FileTier): Promise<string | undefined> => {
  const roots = { safe: cmd.env.EIN_FILE_ROOT_PATH, volatile: cmd.env.EIN_VOLATILE_FILE_ROOT_PATH || cmd.env.EIN_FILE_ROOT_PATH, db: undefined };
  const root = roots[to];
  if (!root) return undefined;
  const samples = await sampleDisk((['safe', 'volatile'] as const).map((tier) => ({ tier, path: roots[tier] ?? '' })));
  const device = (tier: FileTier) => samples.find((sample) => sample.tier === tier)?.device;
  const free = samples.find((sample) => sample.tier === to)?.freeBytes;
  if (free === undefined) return undefined;

  let [added, largest] = [0, 0];
  for (const { tier, size } of files) {
    if (tier === to) continue;
    largest = Math.max(largest, size);
    if (device(tier) !== device(to)) added += size;
  }
  const needed = Math.max(added, largest) * SPACE_FACTOR;
  return needed > free ? `not enough space: this needs ${humanizeSize(needed)} free on the ${to} tier, and ${humanizeSize(free)} is` : undefined;
};

/**
 * Moves the bytes of files to another storage tier (`vfs.moveToTier`): each keeps its id, links,
 * history and content. With `-r` the files in and below a path are moved too. One that is being written,
 * whose bytes have other names on the disk or are kept elsewhere, or that would stop being a
 * comment, or become one, as those are told by being in the database, is named and left. It can be stopped and run again.
 */
export const tierMove = async (cmd: Command): CmdReturn => {
  const flags = parseArgs(cmd.args, {
    boolean: ['dry-run', 'recursive', 'shared', 'verbose'],
    string: ['to'],
    alias: { n: 'dry-run', r: 'recursive', v: 'verbose' },
  });
  const fail = async (message: string) => {
    if (cmd.json) await cmd.writeJSON({ error: `tier-move: ${message}` });
    else await cmd.writeError(`tier-move: ${message}\n`);
    return 1;
  };
  if (!isAdmin(cmd.access)) return await fail('administrators only');
  const to = TIERS.find((tier) => flags.to !== undefined && tier === tierName(flags.to));
  if (!to) return await fail(`--to takes one of ${TIERS.join(', ')}`);
  const paths = flags._.map(String);
  if (paths.length === 0) return await fail('no file given');
  const dryRun = Boolean(flags['dry-run']);
  const verbose = Boolean(flags.verbose) && !cmd.json;
  const vfs = cmd.sys.vfs;

  const files = new Map<NodeId, Found>();
  const answer: TierMoved = { to, files: 0, moved: 0, bytes: 0, recorded: 0, there: 0, left: 0, failed: 0, complete: true };
  const failed = async (path: string, reason: string) => {
    answer.failed++;
    await cmd.writeError(`tier-move: ${path}: ${reason}\n`);
  };
  for (const given of paths) {
    const path = resolve(cmd.cwd, given);
    try {
      const node = await vfs.get(cmd.access, path);
      if (node.type === NODE_TYPE_FILE) files.set(node.id, foundAt(path, node));
      else if (!flags.recursive) await failed(given, `is a ${node.type}, not a file (-r moves the files in it)`);
      if (!flags.recursive) continue;
      let after: { value: string | null; id: NodeId } | undefined;
      for (let isLast = false; !isLast && !cmd.interrupted;) {
        const page = await vfs.query(cmd.access, { types: [NODE_TYPE_FILE], within: path, after, limit: PAGE });
        for (const entry of page) {
          if (!files.has(entry.id)) files.set(entry.id, foundAt(entry.absPath, entry.node));
        }
        isLast = page.length < PAGE;
        after = page.length > 0 ? { value: null, id: page[page.length - 1].id } : undefined;
      }
    } catch (error) {
      await failed(given, error instanceof Error ? error.message : String(error));
    }
  }
  answer.files = files.size;

  const refusal = await spaceRefusal(cmd, [...files.values()], to);
  if (refusal) return await fail(refusal);

  for (const [id, file] of files) {
    if (cmd.interrupted) break;
    try {
      // Markdown in a folder named `comments` is a comment when it is in the database, and a document when not
      if (file.isCommentLike && (file.tier === 'db') !== (to === 'db')) {
        throw new NodeBytesHeldError(to === 'db' ? 'in the database it would be taken for a comment' : 'a comment stays in the database');
      }
      const { from, size, outcome } = await vfs.moveToTier(cmd.access, file.path, to, { dryRun, id, shared: Boolean(flags.shared), signal: cmd.interruptSignal });
      answer[outcome]++;
      if (outcome === 'moved') answer.bytes += size;
      if (verbose && outcome !== 'there') await cmd.writeLn(`${outcome} ${file.path} (${from}, ${humanizeSize(size)})`);
    } catch (error) {
      if (cmd.interrupted) break;
      if (error instanceof NodeBytesHeldError) {
        answer.left++;
        await cmd.writeError(`tier-move: ${file.path} left where it is: ${error.message}\n`);
      } else if (error instanceof NodeNotFoundError) {
        await failed(file.path, 'removed or moved meanwhile');
      } else {
        await failed(file.path, error instanceof ResourceNotFoundError ? 'its bytes are gone' : error instanceof Error ? error.message : String(error));
      }
    }
  }
  if (cmd.interrupted) answer.complete = false;

  if (cmd.json) {
    await cmd.writeJSON(answer satisfies TierMoved);
  } else {
    const would = dryRun ? 'to be ' : '';
    await cmd.writeLn(
      `${answer.files} file(s)${answer.complete ? '' : ', stopped before the last'}: ${answer.moved} ${would}moved to the ${to} tier (${humanizeSize(answer.bytes)})` +
        `${answer.recorded > 0 ? `, ${answer.recorded} in the same place and ${would}recorded` : ''}${answer.there > 0 ? `, ${answer.there} there already` : ''}` +
        `${answer.left > 0 ? `, ${answer.left} left` : ''}${answer.failed > 0 ? `, ${answer.failed} failed` : ''}${dryRun ? ' (dry run)' : ''}`,
    );
  }
  if (cmd.interrupted) return 130;
  return answer.failed + answer.left > 0 ? 1 : 0;
};

tierMove.spec = {
  name: 'tier-move',
  admin: true,
  effect: 'write' as const,
  description:
    'Move the bytes of files to another storage tier: safe (the originals), volatile (what can be made again, and a backup may leave out) or db (small files, in the database). A file keeps its id, links, history and content',
  args: [{ name: 'path', type: 'path' as const, variadic: true, description: 'The files to move' }],
  flags: [
    { name: 'to', type: 'string' as const, values: [...TIERS], description: 'The tier to move them to: safe, volatile or db' },
    { name: 'r', type: 'bool' as const, description: 'Move the files in and below each path too' },
    { name: 'n', dryRun: true, type: 'bool' as const, description: 'Dry run: say what would be moved' },
    {
      name: 'shared',
      type: 'bool' as const,
      description:
        "Move also a file whose bytes have other names on the disk, such as an album folder's, which keep the bytes they have, and one whose stored file is a link to bytes kept elsewhere, which stay there",
    },
    { name: 'v', type: 'bool' as const, description: 'Name each file moved' },
  ],
  examples: ['tier-move --to db -n -r /etc', 'tier-move --to safe /home/anna/boat.jpg'],
  returns: 'how many files were moved and their bytes, and how many were there already, were left, and failed. It fails when any was left or failed.',
};
