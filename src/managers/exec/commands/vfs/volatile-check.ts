import { join } from '@std/path';
import { ADMIN_ACCESS, isAdmin } from '../../../../lib/access/mod.ts';
import type { VolatileCheck } from '../../../../lib/api/mod.ts';
import { parseArgs } from '../../../../lib/args/mod.ts';
import { tierOf } from '../../../../registries/file/tier.ts';
import type { FileStat } from '../../../../registries/file/types.ts';
import { ResourceNotFoundError } from '../../../../registries/types.ts';
import type { NodeAttrsUpdate, NodeId, NodeQueryEntry } from '../../../../vfs/mod.ts';
import { type FileAttrs, NODE_TYPE_FILE } from '../../../../vfs/types/file.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';

/** Files one query page returns. */
const PAGE = 1000;

/** How long after a check `--if-due` starts no other. */
const DUE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * A file whose bytes changed less than this ago is not judged by its size: whoever writes it
 * records the new size once the bytes are there. A check that met one is not whole.
 */
const SETTLED_MS = 10 * 60 * 1000;

/**
 * The record of the last whole check, in the root of the volatile tier: it goes with the files it
 * is about, so an emptied or a new folder has none and is due.
 */
const CHECKED_FILE = '.ein-checked';

/** The files a page holds that are on the volatile tier and have bytes by their node, or had, once each. */
const onVolatile = (page: NodeQueryEntry[]): Map<NodeId, NodeQueryEntry> =>
  new Map(
    page.filter(({ node }) => tierOf({ ...node.attrs, tier: node.props.tier }) === 'volatile' && (Number(node.attrs.size ?? 0) > 0 || node.attrs.lostAt))
      .map((entry) => [entry.id, entry]),
  );

/**
 * What a stat, or its failure, says of a file: its bytes are there, or were and are not; they are
 * there again after it was marked, as when their disk is mounted once more; someone may be writing
 * it now; or it could not be asked.
 */
const stateOf = (stat: PromiseSettledResult<unknown>, attrs: Partial<FileAttrs>): 'there' | 'lost' | 'back' | 'writing' | 'failed' => {
  const marked = !(Number(attrs.size ?? 0) > 0);
  if (stat.status === 'rejected') return stat.reason instanceof ResourceNotFoundError ? 'lost' : 'failed';
  const { size, mtime } = stat.value as FileStat;
  if (size > 0 && size === Number(marked ? attrs.lostSize : attrs.size)) return marked ? 'back' : 'there';
  // Marking a file leaves an empty one in its place, which no one is writing.
  return size === 0 && marked || Date.now() - (mtime ?? 0) > SETTLED_MS ? 'lost' : 'writing';
};

/**
 * Whether a file was marked after the check a folder has the record of: by a check of another folder,
 * as when this one's disk was not mounted, or by one that did not come to its end.
 */
const markedSince = async (vfs: Command['sys']['vfs'], checkedAt: string): Promise<boolean> =>
  (await vfs.query(ADMIN_ACCESS, { types: [NODE_TYPE_FILE], where: [{ ref: 'lostAt', op: 'gt', value: checkedAt }], limit: 1 })).length > 0;

/**
 * Finds the files made from others (`sourceId`) whose bytes are gone from the volatile tier, or are
 * not as long as their node says, and records it on each: size 0, `lostAt`, and in `lostSize` the size
 * it had. A read of it then answers as for one never made, and what makes such files, a module's
 * heal, finds it by `lostAt` and makes it again. One marked before is marked anew while it is still
 * gone, for a pipeline that was not there to start on the first mark, and gets its size back once its
 * bytes are there again. Nothing else is written or removed; a file whose storage cannot be asked, or
 * whose bytes are on another tier, is left as it is.
 *
 * Nothing is marked unless the tier's folder can be written, which one whose disk is not mounted
 * most often cannot.
 */
export const volatileCheck = async (cmd: Command): CmdReturn => {
  const flags = parseArgs(cmd.args, { boolean: ['dry-run', 'if-due', 'verbose'], alias: { n: 'dry-run', v: 'verbose' } });
  const fail = async (message: string) => {
    if (cmd.json) await cmd.writeJSON({ error: `volatile-check: ${message}` });
    else await cmd.writeError(`volatile-check: ${message}\n`);
    return 1;
  };
  if (!isAdmin(cmd.access)) return await fail('administrators only');
  const dry = Boolean(flags['dry-run']);
  const verbose = Boolean(flags.verbose) && !cmd.json;
  const vfs = cmd.sys.vfs;
  const root = cmd.env.EIN_VOLATILE_FILE_ROOT_PATH || cmd.env.EIN_FILE_ROOT_PATH;
  const record = root ? join(root, CHECKED_FILE) : undefined;

  if (flags['if-due'] && record) {
    const checkedAt = (await Deno.readTextFile(record).catch(() => '')).trim();
    if (Date.now() - Date.parse(checkedAt) < DUE_AFTER_MS && !await markedSince(vfs, checkedAt)) {
      if (cmd.json) await cmd.writeJSON({ checked: 0, lost: 0, back: 0, failed: 0, complete: false, checkedAt } satisfies VolatileCheck);
      else if (flags.verbose) await cmd.writeLn(`not due: last checked ${checkedAt}`);
      return 0;
    }
  }

  if (record && !dry) {
    try {
      await Deno.writeTextFile(`${record}.new`, '');
    } catch (error) {
      return await fail(`${root} cannot be written, so nothing is marked; is its disk mounted? ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const answer: VolatileCheck = { checked: 0, lost: 0, back: 0, failed: 0, complete: false };
  const report = async (file: NodeQueryEntry, reason: unknown) => {
    answer.failed++;
    await cmd.writeError(`volatile-check: ${file.absPath}: ${reason instanceof Error ? reason.message : String(reason)}\n`);
  };
  let writing = false;
  let ended = false;
  let after: { value: string | null; id: NodeId } | undefined;
  do {
    if (cmd.interrupted) break;
    const page = await vfs.query(ADMIN_ACCESS, { types: [NODE_TYPE_FILE], where: [{ ref: 'sourceId', op: 'exists' }], after, limit: PAGE });
    const files = onVolatile(page);
    const stats = await vfs.statMany(ADMIN_ACCESS, [...files.keys()]);
    const changes: { file: NodeQueryEntry; count: 'lost' | 'back'; attrs: NodeAttrsUpdate<FileAttrs> }[] = [];
    const lostAt = new Date().toISOString();
    for (const [id, stat] of stats) {
      const file = files.get(id)!;
      const attrs = file.node.attrs as Partial<FileAttrs>;
      answer.checked++;
      const state = stateOf(stat, attrs);
      if (state === 'lost') {
        changes.push({ file, count: 'lost', attrs: { size: 0, lostAt, lostSize: attrs.size || attrs.lostSize || null } });
      } else if (state === 'back') {
        changes.push({ file, count: 'back', attrs: { size: attrs.lostSize, lostAt: null, lostSize: null } });
      } else if (state === 'writing') {
        writing = true;
      } else if (stat.status === 'rejected') {
        await report(file, stat.reason);
      }
    }

    // A file made again since has a node of its own at the path, and one removed or in a trash has none.
    const paths = await vfs.resolveIdPaths(ADMIN_ACCESS, changes.map(({ file }) => file.id));
    const current = changes.filter(({ file }) => paths.get(file.id)?.includes(file.absPath));
    const written = dry ? undefined : await vfs.updateEach(ADMIN_ACCESS, current.map(({ file, attrs }) => ({ ref: file.absPath, attrs })));
    for (const [i, { file, count }] of current.entries()) {
      const result = written?.[i];
      if (result?.status !== 'rejected') {
        answer[count]++;
        if (verbose) await cmd.writeLn(`${count} ${file.absPath}`);
      } else if (await vfs.exists(ADMIN_ACCESS, file.absPath).catch(() => true)) {
        await report(file, result.reason);
      }
    }
    ended = page.length < PAGE;
    after = page.length > 0 ? { value: null, id: page[page.length - 1].id } : undefined;
  } while (!ended);
  answer.complete = ended && !writing;

  if (record && !dry) {
    if (answer.complete) {
      await Deno.writeTextFile(`${record}.new`, `${new Date().toISOString()}\n`);
      await Deno.rename(`${record}.new`, record);
    } else {
      await Deno.remove(`${record}.new`).catch(() => {});
    }
  }

  if (cmd.json) {
    await cmd.writeJSON(answer satisfies VolatileCheck);
  } else {
    await cmd.writeLn(
      `${answer.checked} file(s) checked${ended ? writing ? ', some while they were written' : '' : ', stopped before the end'}: ` +
        `${answer.lost} without their bytes${dry ? '' : ', marked to be made again'}` +
        `${answer.back > 0 ? `, ${answer.back} there again` : ''}${answer.failed > 0 ? `, ${answer.failed} failed` : ''}${dry ? ' (dry run)' : ''}`,
    );
  }
  return answer.failed > 0 ? 1 : 0;
};

volatileCheck.spec = {
  name: 'volatile-check',
  effect: 'write' as const,
  description: 'Find the renditions and other files made from others whose bytes are gone from the volatile tier, and mark them to be made again',
  args: [],
  flags: [
    { name: 'n', dryRun: true, type: 'bool' as const, description: 'Dry run: count them without marking them' },
    {
      name: 'if-due',
      type: 'bool' as const,
      description: 'Only when the last whole check is more than a week old, the folder has no record of one, or a file was marked since',
    },
    { name: 'v', type: 'bool' as const, description: 'Name each file found' },
  ],
  examples: ['volatile-check -n', 'volatile-check -v'],
  returns: 'how many files it asked about and how many had lost their bytes; those are empty nodes marked `lostAt` until they are made again or their bytes are back.',
};
