import { ADMIN_ACCESS } from '../../../../lib/access/mod.ts';
import { markBelow } from '../../../../lib/access/hidden-below.ts';
import { matchLinkAccess } from '../../../../lib/access/hidden-links.ts';
import type { HiddenRepair } from '../../../../lib/api/mod.ts';
import { parseArgs } from '../../../../lib/args/mod.ts';
import type { NodeId, NodePath } from '../../../../vfs/mod.ts';
import { NODE_TYPE_FILE } from '../../../../vfs/types/file.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';

/** Hidden nodes one query page returns. */
const PAGE = 1000;

/**
 * Hides what lies in a hidden folder without being hidden itself: core up to 0.3.16 hid what was
 * added to a hidden folder only for as long as it lay there, so `search --hidden` left it out and it
 * was in sight once moved. Left as it is: what `markBelow` leaves. What was added cannot be told from
 * what lay there unhidden for another reason: someone else's, which `access-set --hide` by the folder's
 * owner does not hide, something shown again by itself, or all of a folder hidden alone
 * (`--no-recursive`). So the dry run, which is the default, names each with `-v`, and its owner's uid.
 */
export const hiddenRepair = async (cmd: Command): CmdReturn => {
  const flags = parseArgs(cmd.args, { boolean: ['apply', 'verbose'], alias: { v: 'verbose' } });
  const apply = Boolean(flags.apply);
  const verbose = Boolean(flags.verbose) && !cmd.json;
  const vfs = cmd.sys.vfs;
  const interrupt = new AbortController();
  cmd.onInterrupt(() => interrupt.abort());

  const answer: HiddenRepair = { checked: 0, hidden: 0, files: 0, failed: 0, complete: true };
  // Found from two hidden folders, one inside the other, a node is counted once.
  const counted = new Set<NodeId>();
  let after: { value: string | null; id: NodeId } | undefined;
  for (let ended = false; !ended && !interrupt.signal.aborted;) {
    const page = await vfs.query(ADMIN_ACCESS, { hidden: true, after, limit: PAGE });
    const roots = page.filter(({ node }) => !node.props.softlink);
    answer.checked += roots.length;

    const { marked, failed } = await markBelow(vfs, roots.map(({ absPath }) => absPath), { dryRun: !apply, signal: interrupt.signal });
    const paths: NodePath[] = [];
    for (const { path, node } of marked) {
      if (counted.has(node.id)) continue;
      counted.add(node.id);
      paths.push(path);
      answer.hidden++;
      if (node.type === NODE_TYPE_FILE) answer.files++;
      if (verbose) await cmd.writeLn(`${apply ? 'hidden' : 'to be hidden'}: ${path} (uid ${node.props.uid})`);
    }
    if (apply) await matchLinkAccess(vfs, paths);
    for (const { path, error } of failed) {
      answer.failed++;
      await cmd.writeError(`hidden-repair: ${path}: ${error instanceof Error ? error.message : String(error)}\n`);
    }

    ended = page.length < PAGE;
    after = page.length > 0 ? { value: null, id: page[page.length - 1].id } : undefined;
  }
  answer.complete = !interrupt.signal.aborted;

  if (cmd.json) {
    await cmd.writeJSON(answer satisfies HiddenRepair);
  } else {
    await cmd.writeLn(
      `${answer.checked} hidden node(s) checked${answer.complete ? '' : ', not all: run it again'}: ` +
        `${answer.hidden} in them ${apply ? 'hidden' : 'to be hidden'} too, ${answer.files} of them files` +
        `${answer.failed > 0 ? `, ${answer.failed} failed` : ''}${apply ? '' : ' (dry run; --apply does it)'}`,
    );
  }
  if (interrupt.signal.aborted) return 130;
  return answer.failed > 0 ? 1 : 0;
};

hiddenRepair.spec = {
  name: 'hidden-repair',
  admin: true,
  effect: 'read' as const,
  description: 'Hide what was added to a hidden folder or album by an earlier release, which hid it only for as long as it lay there',
  args: [],
  flags: [
    { name: 'apply', writes: true, type: 'bool' as const, description: 'Hide them (default is a dry run)' },
    { name: 'v', type: 'bool' as const, description: 'Name each node, with its owner' },
  ],
  examples: ['hidden-repair -v', 'hidden-repair --apply'],
  returns:
    'how many hidden nodes it looked in, how many nodes in them it hid, how many of those are files, and how many failed. What a hard link elsewhere keeps in sight is left out.',
};
