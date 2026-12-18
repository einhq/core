import { ShowAsError, showAsGroupNamed } from '../../../../lib/auth/show-as.ts';
import { shq } from '../../../../lib/shell-quote/mod.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';
import { runInSession } from './run-in-session.ts';

/**
 * Run a command line showing things as one of the caller's groups sees them (`Access.showAs`): it
 * reads only what that group alone may read and the caller may too, and writes nothing, so a
 * slideshow or a cast started from it leaves out whatever the group was never given. The line runs
 * in a shell of its own, on a session made for it and removed after, starting in the caller's
 * folder; what a screen or a device is given from it (`stream-page`, `stream-file`, a device's
 * `show`) keeps showing things so.
 *
 *   show-as family stream-page '/slideshow?under=/albums/summer&slideshow=screen'
 *   show-as family ls /albums
 */
export const showAs = async (cmd: Command): CmdReturn => {
  const [groupname, ...words] = cmd.args;
  if (!groupname || words.length === 0) {
    await cmd.writeError('usage: show-as <group> <command line>\n');
    return 2;
  }
  let access;
  try {
    access = await showAsGroupNamed(cmd.sys.vfs, cmd.access, groupname);
  } catch (error) {
    if (!(error instanceof ShowAsError)) throw error;
    await cmd.writeError(`show-as: ${error.message}\n`);
    return 1;
  }
  const line = words.length === 1 ? words[0] : words.map(shq).join(' ');
  // The caller's environment, `JSON_OUTPUT` among it, so the line answers as the caller asked.
  const env = { ...cmd.launchEnv, ...(cmd.env.JSON_OUTPUT !== undefined ? { JSON_OUTPUT: cmd.env.JSON_OUTPUT } : {}) };
  // The line starts in the caller's folder, or at `/` when that is gone, so a relative path never
  // names a file in some other folder; what the group may not read there is refused as it is read.
  const start = `cd -- ${shq(cmd.cwd)} 2>/dev/null || cd /\n`;
  return await runInSession(cmd, access, `${start}${line}`, { name: 'show-as', env });
};

showAs.spec = {
  name: 'show-as',
  effect: 'read' as const,
  json: false,
  description:
    'Run a command line showing things as one of your groups sees them: only what that group may read, and you too, and no writes. For a slideshow or a cast that leaves out what the group was never given',
  args: [
    { name: 'group', type: 'group' as const, description: 'one of your groups, neither admin nor a private group' },
    { name: 'line', type: 'string' as const, description: 'the command line, as one argument or as its words' },
  ],
  examples: [
    'show-as family ls /albums',
    "show-as family stream-page '/slideshow?under=/albums/summer&slideshow=screen'",
    'show-as family stream-file /albums/summer/IMG_0042.jpg',
  ],
};
