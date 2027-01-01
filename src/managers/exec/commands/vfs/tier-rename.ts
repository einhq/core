import { ADMIN_ACCESS } from '../../../../lib/access/mod.ts';
import type { TierRename } from '../../../../lib/api/mod.ts';
import { parseArgs } from '../../../../lib/args/mod.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';

/**
 * Stores the storage tier of each file that has it under a name core up to 0.3.23 gave it, `disk`,
 * under the name it has now, `safe`. Either name is read as the same tier, and no bytes move. Without
 * `--apply` it only counts them. It can be stopped and run again.
 */
export const tierRename = async (cmd: Command): CmdReturn => {
  const apply = Boolean(parseArgs(cmd.args, { boolean: ['apply'] }).apply);

  const answer: TierRename = { renamed: 0, complete: true };
  for await (const count of cmd.sys.vfs.renameTiers(ADMIN_ACCESS, { dryRun: !apply })) {
    answer.renamed += count;
    if (!cmd.interrupted) continue;
    answer.complete = false;
    break;
  }

  if (cmd.json) {
    await cmd.writeJSON(answer satisfies TierRename);
  } else {
    await cmd.writeLn(
      `${answer.renamed} file(s) ${apply ? '' : 'to be '}stored with the name their tier has now` +
        `${answer.complete ? '' : ', not all: run it again'}${apply ? '' : ' (dry run; --apply does it)'}`,
    );
  }
  return answer.complete ? 0 : 130;
};

tierRename.spec = {
  name: 'tier-rename',
  admin: true,
  effect: 'read' as const,
  description: "Store the storage tier of files that an earlier release stored as 'disk' as 'safe', the name that tier has now",
  args: [],
  flags: [{ name: 'apply', writes: true, type: 'bool' as const, description: 'Store it (default is a dry run)' }],
  examples: ['tier-rename', 'tier-rename --apply'],
  returns: 'how many files had the old name. Either name is read as the same tier, and no content moves.',
};
