import { basename, dirname, resolve } from '@std/path';
import { decodeTime } from '@std/ulid';
import { ADMIN_ACCESS } from '../../../../lib/access/mod.ts';
import type { RestoreCheck } from '../../../../lib/api/mod.ts';
import { parseArgs } from '../../../../lib/args/mod.ts';
import { extensionOfMimetype, refineMimeByName } from '../../../../lib/media/mod.ts';
import { humanizeSize } from '../../../../lib/utils/humanize-size.ts';
import { type FileTier, tierOf } from '../../../../registries/file/tier.ts';
import type { FileStat, FileStatX } from '../../../../registries/file/types.ts';
import { ResourceNotFoundError } from '../../../../registries/types.ts';
import type { NodeId, NodeQueryEntry, NodeVFS } from '../../../../vfs/mod.ts';
import { NodeBytesHeldError, NodeNotFoundError } from '../../../../vfs/errors.ts';
import { NODE_TYPE_DIRECTORY } from '../../../../vfs/types/directory.ts';
import { FILE_SETTLED_MS, type FileAttrs, NODE_TYPE_FILE } from '../../../../vfs/types/file.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';

/** Files one query page returns. */
const PAGE = 1000;

/** How much later than its node a file's bytes are written when nothing changed: the node is told of them once they are there. */
const RECORDED_MS = 60 * 1000;

const attrsOf = ({ node }: NodeQueryEntry): Partial<FileAttrs> => node.attrs;

/** The tier a file's node names, or its attrs lead to. */
const tierOfFile = ({ node }: NodeQueryEntry): FileTier => tierOf({ ...node.attrs, tier: node.props.tier });

/** The files a page holds whose bytes are on the safe or the volatile tier by their node, once each. */
const onDisk = (page: NodeQueryEntry[]): NodeQueryEntry[] => [
  ...new Map(page.filter((file) => tierOfFile(file) !== 'db').map((entry) => [entry.id, entry])).values(),
];

/**
 * Whether a file holds what its node tells of. One as long as its node says was still written later when its
 * bytes are newer than anything the node knows, and then its hash decides. One of another length was
 * written later only when it is newer: an older one was damaged where it lies. A node without a length
 * was made for an upload that was still going on.
 */
const stateOf = async (vfs: NodeVFS, file: NodeQueryEntry, stat: FileStat): Promise<'same' | 'missing' | 'changed' | 'damaged' | 'writing'> => {
  const { size = 0, sha256 } = attrsOf(file);
  const mtime = stat.mtime ?? 0;
  const modtime = file.node.props.modtime?.timestamp ?? 0;
  if (size === 0 && stat.size === 0) return 'same';
  const isSameSize = stat.size === size;
  if (isSameSize && (!sha256 || mtime <= modtime + RECORDED_MS)) return 'same';
  if (Date.now() - mtime < FILE_SETTLED_MS) return 'writing';
  // What a read of a file without bytes leaves in its place
  if (stat.size === 0) return 'missing';
  if (!isSameSize) return size === 0 || mtime > modtime ? 'changed' : 'damaged';
  return ((await vfs.statX(ADMIN_ACCESS, file.absPath)) as FileStatX).sha256 === sha256 ? 'same' : 'changed';
};

/** What a file without a node is named: the day its id was made (UTC), which is when it came to EiN, and the id. */
const nameOf = (id: NodeId, { mimetype }: FileStatX): string => `${new Date(decodeTime(id)).toISOString().slice(0, 10)} ${id}${extensionOfMimetype(mimetype)}`;

/** The folder at `path`, made for its parent's owner alone when it is not there. */
const ensureFolder = async (vfs: NodeVFS, path: string): Promise<void> => {
  const { props } = await vfs.get(ADMIN_ACCESS, dirname(path));
  await vfs.ensure(ADMIN_ACCESS, NODE_TYPE_DIRECTORY, dirname(path), basename(path), { props: { mode: 0o700, uid: props.uid, gid: props.gid, acl: [] } });
};

/**
 * Compares the files on disk with the nodes after a database was restored onto files of a later moment
 * (`setup.sh --restore` of a backup without the files):
 *
 * - a stored file that no node has came later. With `--apply` it becomes a file in the folder of `--to`,
 *   named by the day it came and its id; its name and place are nowhere;
 * - a file whose bytes are on the other of the safe and the volatile tier was moved later (`tier-move`).
 *   With `--apply` its node names that tier, once the bytes are seen to have the node's hash. A version
 *   without a tier of its own is put on the safe tier instead, as `tier-repair` does: nothing tells that
 *   it was moved on purpose;
 * - a file whose bytes are gone was deleted later, or moved to the database. It is only reported: nothing brings the bytes back;
 * - a file with other bytes than its node tells of was written later. With `--apply` the node gets the
 *   size and the hash of what is there;
 * - a file of another length than its node tells of, and no newer than it, is damaged. It is only reported,
 *   and its node still tells what a good copy is.
 *
 * Of the files made from others on the volatile tier only the moved ones are told: what that tier has lost
 * of them is `volatile-check`'s. A file in a trash is not looked at, nor one written
 * in the last ten minutes, which someone may be writing. It can be stopped and run again.
 */
export const restoreCheck = async (cmd: Command): CmdReturn => {
  const flags = parseArgs(cmd.args, { boolean: ['apply', 'verbose'], string: ['to'], alias: { v: 'verbose' } });
  const fail = async (message: string) => {
    if (cmd.json) await cmd.writeJSON({ error: `restore-check: ${message}` });
    else await cmd.writeError(`restore-check: ${message}\n`);
    return 1;
  };
  const apply = Boolean(flags.apply);
  if (apply && !flags.to) return await fail('--apply puts the files that have no node in a folder: name it with --to');
  const folder = flags.to ? resolve(cmd.cwd, flags.to) : undefined;
  const say = async (line: string) => {
    if (!cmd.json) await cmd.writeLn(line);
  };
  const vfs = cmd.sys.vfs;
  if (apply && folder) {
    const there = await vfs.exists(ADMIN_ACCESS, folder) ? folder : dirname(folder);
    if (!await vfs.exists(ADMIN_ACCESS, there)) return await fail(`there is no ${there} to make the folder in`);
    if ((await vfs.get(ADMIN_ACCESS, there)).type !== NODE_TYPE_DIRECTORY) return await fail(`${there} is not a folder`);
  }

  const answer: RestoreCheck = { checked: 0, unowned: { files: 0, bytes: 0 }, adopted: 0, moved: [], missing: [], changed: [], damaged: [], failed: 0, complete: true };
  const report = async (what: string, error: unknown) => {
    answer.failed++;
    await cmd.writeError(`restore-check: ${what}: ${error instanceof Error ? error.message : String(error)}\n`);
  };

  /** Whether the bytes of `file` are on the other tier than its node names, which is then reported, and recorded with `--apply`. */
  const isMoved = async (file: NodeQueryEntry): Promise<boolean> => {
    const { frozen, sourceId } = attrsOf(file);
    const isUntoldVersion = Boolean(frozen && sourceId) && file.node.props.tier === undefined;
    const tier = await vfs.recordTier(ADMIN_ACCESS, file.absPath, { id: file.id, dryRun: !apply || isUntoldVersion });
    if (!tier) return false;
    if (apply && isUntoldVersion) await vfs.moveToSafe(ADMIN_ACCESS, file.absPath, { id: file.id });
    answer.moved.push(file.absPath);
    await say(`moved ${file.absPath} (its bytes ${apply && isUntoldVersion ? 'were' : 'are'} on the ${tier} tier)`);
    return true;
  };

  const check = async (file: NodeQueryEntry, stat: PromiseSettledResult<unknown>) => {
    if (stat.status === 'rejected' && !(stat.reason instanceof ResourceNotFoundError)) {
      // There, and not where its node says
      if (await isMoved(file)) return;
      throw stat.reason;
    }
    const { size = 0, sourceId } = attrsOf(file);
    if (tierOfFile(file) === 'volatile' && sourceId) {
      if (stat.status === 'fulfilled' && (stat.value as FileStat).size !== size) await isMoved(file);
      return;
    }
    const isNeverWritten = !size;
    const state = stat.status === 'rejected' ? (isNeverWritten ? 'same' : 'missing') : await stateOf(vfs, file, stat.value as FileStat);
    // Its own bytes may be on the other tier all the same, beside an empty file or a part of one here
    if (stat.status === 'fulfilled' && (state === 'missing' || state === 'damaged') && await isMoved(file)) return;
    if (state === 'changed') {
      const other = await vfs.recordTier(ADMIN_ACCESS, file.absPath, { id: file.id, dryRun: true });
      if (other) throw new Error(`it has newer bytes than its node tells of, and those its node tells of are on the ${other} tier: both are left`);
    }
    if (state === 'writing') answer.complete = false;
    if (state === 'missing') {
      answer.missing.push(file.absPath);
      await say(`missing ${file.absPath}${tierOfFile(file) === 'volatile' ? ' (volatile)' : ''}`);
    }
    if (state === 'damaged') {
      answer.damaged.push(file.absPath);
      await say(`damaged ${file.absPath}`);
    }
    if (state !== 'changed') return;
    if (apply) {
      const { size, sha256, mimetype, mtime } = (await vfs.statX(ADMIN_ACCESS, file.absPath)) as FileStatX;
      const attrs = { size, sha256, mimetype: refineMimeByName(mimetype, file.absPath), writtenAt: new Date(mtime ?? Date.now()).toISOString() };
      await vfs.update(ADMIN_ACCESS, file.absPath, { attrs });
    }
    answer.changed.push(file.absPath);
    await say(`changed ${file.absPath}`);
  };

  let ended = false;
  let after: { value: string | null; id: NodeId } | undefined;
  while (!ended && !cmd.interrupted) {
    const page = await vfs.query(ADMIN_ACCESS, { types: [NODE_TYPE_FILE], after, limit: PAGE });
    const files = onDisk(page);
    const stats = await vfs.statMany(ADMIN_ACCESS, files.map(({ id }) => id));
    for (const file of files) {
      if (cmd.interrupted) break;
      const stat = stats.get(file.id);
      // Removed since the page was read
      if (!stat) continue;
      answer.checked++;
      try {
        await check(file, stat);
      } catch (error) {
        if (error instanceof NodeBytesHeldError) answer.complete = false;
        else if (!(error instanceof NodeNotFoundError)) await report(file.absPath, error);
      }
    }
    ended = page.length < PAGE;
    after = page.length > 0 ? { value: null, id: page[page.length - 1].id } : undefined;
  }

  if (ended && !cmd.interrupted) {
    for await (const { id, size, mtime } of vfs.unownedFiles(ADMIN_ACCESS)) {
      if (cmd.interrupted) break;
      if (Date.now() - mtime < FILE_SETTLED_MS) {
        answer.complete = false;
        continue;
      }
      answer.unowned.files++;
      answer.unowned.bytes += size;
      if (!apply || !folder) {
        if (flags.verbose) await say(`no node ${id} (${humanizeSize(size)}, written ${new Date(mtime).toISOString()})`);
        continue;
      }
      try {
        if (!answer.folder) {
          await ensureFolder(vfs, folder);
          answer.folder = folder;
        }
        const node = await vfs.adoptFile(ADMIN_ACCESS, id, folder, (file) => nameOf(id, file));
        answer.adopted++;
        if (flags.verbose) await say(`put back ${folder}/${node.attrs.name}`);
      } catch (error) {
        await report(answer.folder ? id : folder, error);
        // Nothing can be put in a folder that is not there
        if (!answer.folder) break;
      }
    }
  }
  if (!ended || cmd.interrupted) answer.complete = false;

  if (cmd.json) {
    await cmd.writeJSON(answer satisfies RestoreCheck);
  } else {
    const { files, bytes } = answer.unowned;
    await say(
      `${answer.checked} file(s) checked${answer.complete ? '' : ', not all: run it again'}: ` +
        `${answer.moved.length} on another tier than recorded${apply && answer.moved.length > 0 ? ', recorded now' : ''}, ` +
        `${answer.missing.length} without their bytes, ${answer.changed.length} with others than recorded${
          apply && answer.changed.length > 0 ? ', recorded now' : ''
        }, ${answer.damaged.length} damaged. ` +
        `${files} stored file(s) without a node (${humanizeSize(bytes)})${answer.folder ? `, ${answer.adopted} now in ${answer.folder}` : ''}` +
        `${answer.failed > 0 ? `. ${answer.failed} failed` : ''}${apply ? '' : ' (dry run; --apply --to <folder> puts them there)'}`,
    );
  }
  return answer.failed > 0 ? 1 : 0;
};

restoreCheck.spec = {
  name: 'restore-check',
  admin: true,
  effect: 'read' as const,
  description:
    'After a restore of the database onto files of a later moment: find the stored files that have no node, the files whose bytes are on another storage tier, gone or damaged, and those written since',
  args: [],
  flags: [
    {
      name: 'apply',
      writes: true,
      type: 'bool' as const,
      description: 'Put the files without a node in the folder of `--to`, and record what the ones written since hold and where the moved ones are (default is a dry run)',
    },
    {
      name: 'to',
      type: 'path' as const,
      description: 'With `--apply`, the folder for the files without a node, made for the owner of the folder it is in when it is not there',
    },
    { name: 'v', type: 'bool' as const, description: 'Name each stored file without a node too' },
  ],
  examples: ['restore-check', 'restore-check --apply --to /home/helen/staging/files/inbox/restored'],
  returns:
    'how many files it looked at, the paths of those whose bytes are on the other of the safe and the volatile tier, gone, damaged or written since, and how many stored files have no node. Those are named by the day they came and their id, since their names went with the database. A file in a trash is not looked at.',
};
