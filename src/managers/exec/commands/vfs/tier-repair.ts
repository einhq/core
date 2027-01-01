import { ADMIN_ACCESS } from '../../../../lib/access/mod.ts';
import type { TierRepair } from '../../../../lib/api/mod.ts';
import { parseArgs } from '../../../../lib/args/mod.ts';
import { humanizeSize } from '../../../../lib/utils/humanize-size.ts';
import type { FileStat } from '../../../../registries/file/types.ts';
import { ResourceNotFoundError } from '../../../../registries/types.ts';
import type { NodeId, NodeQueryEntry, NodeVFS } from '../../../../vfs/mod.ts';
import { NodeBytesHeldError, NodeNotFoundError } from '../../../../vfs/errors.ts';
import { FILE_SETTLED_MS, type FileAttrs, NODE_TYPE_FILE } from '../../../../vfs/types/file.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';

/** Files one query page returns. */
const PAGE = 1000;

const attrsOf = ({ node }: NodeQueryEntry): Partial<FileAttrs> => node.attrs;

/**
 * Those of `files` that are not below the file they were made from, by any name of the two: nothing
 * makes their bytes again. One without a path, removed or in a trash, is not among them.
 */
const apartFromSource = async (vfs: NodeVFS, files: NodeQueryEntry[]): Promise<Set<NodeId>> => {
  const sources = await vfs.resolveIdPaths(ADMIN_ACCESS, [...new Set(files.map((file) => attrsOf(file).sourceId!))]);
  const isBelow = (path: string, file: NodeQueryEntry) => sources.get(attrsOf(file).sourceId!)?.some((source) => path.startsWith(`${source}/`)) ?? false;

  const apart = files.filter((file) => !isBelow(file.absPath, file));
  const names = await vfs.resolveIdPaths(ADMIN_ACCESS, apart.map(({ id }) => id));
  return new Set(apart.filter((file) => names.get(file.id)?.every((path) => !isBelow(path, file))).map(({ id }) => id));
};

/**
 * Puts on the safe tier the files made from others (`sourceId`) whose bytes nothing makes again, and
 * records that tier on them:
 *
 * - a version (`frozen`) whose bytes are not on the safe tier, which is where it is read, so it reads
 *   as empty: core up to 0.3.14 left them on the volatile tier when it copied one;
 * - a version or a rendition that is not below the file it was made from, such as one copied without it;
 * - a version whose `frozen` mark core up to 0.3.14 lifted: its bytes are on the safe tier, and its node
 *   says the volatile one.
 *
 * What is below its file and reads as it should is left as it is. So is a file whose bytes are nowhere,
 * or not the ones its node tells of, which is reported, and one in a trash, for a run after it is
 * restored. Without `--apply` it only says what it would do, without comparing a file's bytes with
 * the node's hash, which a move does. It can be stopped and run again, and then puts right what the
 * stop left half done.
 */
export const tierRepair = async (cmd: Command): CmdReturn => {
  const flags = parseArgs(cmd.args, { boolean: ['apply', 'verbose'], alias: { v: 'verbose' } });
  const apply = Boolean(flags.apply);
  const verbose = Boolean(flags.verbose) && !cmd.json;
  const vfs = cmd.sys.vfs;

  const answer: TierRepair = { checked: 0, moved: 0, bytes: 0, recorded: 0, failed: 0, complete: true };
  let ended = false;
  let after: { value: string | null; id: NodeId } | undefined;
  while (!ended && !cmd.interrupted) {
    const page = await vfs.query(ADMIN_ACCESS, { types: [NODE_TYPE_FILE], where: [{ ref: 'sourceId', op: 'exists' }], after, limit: PAGE });
    const files = [...new Map(page.map((entry) => [entry.id, entry])).values()].filter(({ node }) => (node.props.tier ?? 'safe') === 'safe');
    answer.checked += files.length;

    const unrecorded = files.filter(({ node }) => node.props.tier === undefined);
    const apart = await apartFromSource(vfs, unrecorded);
    const stats = await vfs.statMany(ADMIN_ACCESS, files.map(({ id }) => id));
    for (const file of files) {
      if (cmd.interrupted) break;
      const { frozen, lostAt, size = 0 } = attrsOf(file);
      const isRecorded = file.node.props.tier === 'safe';
      const settled = stats.get(file.id);
      const stat = settled?.status === 'fulfilled' ? settled.value as FileStat : undefined;
      const isBelow = !isRecorded && !apart.has(file.id);
      if (isBelow && stat?.size === size) continue;
      // A rendition below its file, unless its storage is there and not where its node says.
      if (isBelow && !frozen && (settled?.status !== 'rejected' || settled.reason instanceof ResourceNotFoundError)) continue;
      if (!isRecorded && !frozen && stat && Date.now() - (stat.mtime ?? 0) < FILE_SETTLED_MS) {
        answer.complete = false;
        if (verbose) await cmd.writeLn(`written just now, left for later: ${file.absPath}`);
        continue;
      }

      try {
        // Marked by `volatile-check`: the empty file in its place is not its content.
        if (!isRecorded && lostAt && !size) throw new ResourceNotFoundError(file.id);
        const from = await vfs.moveToSafe(ADMIN_ACCESS, file.absPath, { dryRun: !apply, id: file.id });
        if (from === 'volatile') {
          answer.moved++;
          answer.bytes += size;
        } else if (isRecorded) {
          continue;
        } else {
          answer.recorded++;
        }
        if (verbose) await cmd.writeLn(`${from === 'volatile' ? 'moved' : 'recorded'} ${file.absPath}`);
      } catch (error) {
        if (error instanceof NodeNotFoundError) {
          // Removed since the page was read, or at another path now
          if ((await vfs.resolveIdPaths(ADMIN_ACCESS, [file.id])).has(file.id)) answer.complete = false;
          continue;
        }
        if (error instanceof NodeBytesHeldError) {
          answer.complete = false;
          if (verbose) await cmd.writeLn(`being written, left for later: ${file.absPath}`);
          continue;
        }
        // A rendition below its file whose bytes are gone is `volatile-check`'s.
        if (isBelow && !frozen && error instanceof ResourceNotFoundError) continue;
        answer.failed++;
        const reason = error instanceof ResourceNotFoundError ? 'its bytes are on neither tier' : error instanceof Error ? error.message : String(error);
        await cmd.writeError(`tier-repair: ${file.absPath}: ${reason}\n`);
      }
    }

    ended = page.length < PAGE;
    after = page.length > 0 ? { value: null, id: page[page.length - 1].id } : undefined;
  }
  if (!ended || cmd.interrupted) answer.complete = false;

  if (cmd.json) {
    await cmd.writeJSON(answer satisfies TierRepair);
  } else {
    const would = apply ? '' : 'to be ';
    await cmd.writeLn(
      `${answer.checked} file(s) checked${answer.complete ? '' : ', not all: run it again'}: ` +
        `${answer.moved} ${would}moved to the safe tier (${humanizeSize(answer.bytes)}), ${answer.recorded} there already and ${would}recorded` +
        `${answer.failed > 0 ? `, ${answer.failed} failed` : ''}${apply ? '' : ' (dry run; --apply does it)'}`,
    );
  }
  if (cmd.interrupted) return 130;
  return answer.failed > 0 ? 1 : 0;
};

tierRepair.spec = {
  name: 'tier-repair',
  admin: true,
  effect: 'read' as const,
  description:
    'Put versions and renditions that nothing makes again on the safe tier with the originals: ones copied by an earlier release, moved from their file, or whose frozen mark an earlier release lifted',
  args: [],
  flags: [
    { name: 'apply', writes: true, type: 'bool' as const, description: 'Move them (default is a dry run)' },
    { name: 'v', type: 'bool' as const, description: 'Name each file' },
  ],
  examples: ['tier-repair -v', 'tier-repair --apply'],
  returns:
    'how many files it looked at, how many were on the volatile tier and their bytes, how many were on the safe tier without saying so, and how many failed. A dry run does not read the files, so one with other bytes than its own fails only with `--apply`. A file in a trash is left out: run it again after restoring one.',
};
