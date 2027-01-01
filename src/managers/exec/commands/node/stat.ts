import { resolve } from '@std/path';
import { isVisitor } from '../../../../lib/access/mod.ts';
import { reachedOwnership } from '../../../../lib/access/reached-ownership.ts';
import { parseArgs } from '../../../../lib/args/mod.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';

export const stat = async (cmd: Command): CmdReturn => {
  const flags = parseArgs(cmd.args, {
    boolean: ['L', 'reached'],
  });

  const path = resolve(cmd.cwd, flags._[0] as string || '.');

  const resolveOpts = {
    readlink: flags.L,
  };

  try {
    const found = await cmd.sys.vfs.get(cmd.access, path, resolveOpts);
    // Who the folders above let in is not for a visitor to learn.
    const node = flags.reached && !isVisitor(cmd.access) ? { ...found, reached: await reachedOwnership(cmd.sys.vfs, cmd.access, found, path) } : found;

    if (cmd.json) {
      await cmd.writeJSON(node);
    } else {
      await cmd.writeYAML(node);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await cmd.writeError(`stat: ${path}: ${message}\n`);
    return 1;
  }

  return 0;
};

stat.spec = {
  name: 'stat',
  effect: 'read' as const,
  description: 'Display file or node status',
  args: [
    {
      name: 'path',
      type: 'path' as const,
      description: 'path to node',
    },
  ],
  flags: [
    { name: 'L', type: 'bool' as const, description: 'do not follow symbolic links' },
    { name: 'reached', type: 'bool' as const, description: 'add `reached`: who it is shared with, as far as the folders it is in let them get to it' },
  ],
  examples: [
    'stat /archive/albums/Exempelalbum_2019/files/IMG_0007.jpg',
  ],
  returns: "the node's type, size, mode, owner and times.",
};
