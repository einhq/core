import { ADMIN_ACCESS, VISITOR_ATTRS_ATTR } from '../../../../lib/access/mod.ts';
import { keepBelow } from '../../../../lib/access/words-below.ts';
import type { WordsRepair } from '../../../../lib/api/mod.ts';
import { parseArgs } from '../../../../lib/args/mod.ts';
import type { NodeId, NodePath } from '../../../../vfs/mod.ts';
import { NODE_TYPE_DIRECTORY } from '../../../../vfs/types/directory.ts';
import { NODE_TYPE_FILE } from '../../../../vfs/types/file.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';

/** Folders one query page returns. */
const PAGE = 500;

/**
 * Gives what lies in a folder that lists the attributes a visitor reads that list where it has none:
 * core up to 0.3.18 gave it to a folder that was moved into such a one, and not to what the folder held.
 * The comments on what is given it close with it. Left as it is: what `keepBelow` leaves. What a write
 * cut off before it got there left, and what is put back from a trash, is found the next time.
 */
export const wordsRepair = async (cmd: Command): CmdReturn => {
  const flags = parseArgs(cmd.args, { boolean: ['apply', 'verbose'], alias: { v: 'verbose' } });
  const apply = Boolean(flags.apply);
  const verbose = Boolean(flags.verbose) && !cmd.json;
  const vfs = cmd.sys.vfs;
  const interrupt = new AbortController();
  cmd.onInterrupt(() => interrupt.abort());

  const answer: WordsRepair = { checked: 0, kept: 0, files: 0, failed: 0, complete: true };
  const seen = new Set<NodePath>();
  let after: { value: string | null; id: NodeId } | undefined;
  for (let ended = false; !ended && !interrupt.signal.aborted;) {
    const page = await vfs.query(ADMIN_ACCESS, { types: [NODE_TYPE_DIRECTORY], where: [{ ref: VISITOR_ATTRS_ATTR, op: 'exists' }], after, limit: PAGE });
    answer.checked += page.length;

    const roots = page.map(({ absPath, node }) => ({ path: absPath, list: node.attrs[VISITOR_ATTRS_ATTR] }));
    const { kept, failed } = await keepBelow(vfs, roots, { dryRun: !apply, signal: interrupt.signal, seen });
    for (const { path, node } of kept) {
      answer.kept++;
      if (node.type === NODE_TYPE_FILE) answer.files++;
      if (verbose) await cmd.writeLn(`${apply ? 'kept' : 'to be kept'}: ${path}`);
    }
    for (const { path, error } of failed) {
      answer.failed++;
      await cmd.writeError(`words-repair: ${path}: ${error instanceof Error ? error.message : String(error)}\n`);
    }

    ended = page.length < PAGE;
    after = page.length > 0 ? { value: null, id: page[page.length - 1].id } : undefined;
  }
  answer.complete = !interrupt.signal.aborted;

  if (cmd.json) {
    await cmd.writeJSON(answer satisfies WordsRepair);
  } else {
    await cmd.writeLn(
      `${answer.checked} folder(s) checked${answer.complete ? '' : ', not all: run it again'}: what is said of ` +
        `${answer.kept} file(s) and folder(s) in them ${apply ? 'is' : 'is to be'} kept from visitors, ${answer.files} of them files` +
        `${answer.failed > 0 ? `, ${answer.failed} failed` : ''}${apply ? '' : ' (dry run; --apply does it)'}`,
    );
  }
  if (interrupt.signal.aborted) return 130;
  return answer.failed > 0 ? 1 : 0;
};

wordsRepair.spec = {
  name: 'words-repair',
  admin: true,
  effect: 'read' as const,
  description:
    'Keep the note, tags and comments on what an earlier release moved in among the documents with its folder from whoever is not signed in, a share link to it included, as those on the folder are; everyone with an account reads them as before',
  args: [],
  flags: [
    { name: 'apply', writes: true, type: 'bool' as const, description: 'Keep them (default is a dry run)' },
    { name: 'v', type: 'bool' as const, description: 'Name each file and folder' },
  ],
  examples: ['words-repair -v', 'words-repair --apply'],
  returns:
    'how many such folders it looked in, how many files and folders in them it closed, how many of those are files, and how many failed. What has a hard link elsewhere is left out.',
};
