import { join } from '@std/path';
import { ADMIN_ACCESS } from '../../../../lib/access/mod.ts';
import type { SessionHandover, ShownAsGroup, SignInShownAs } from '../../../../lib/api/users.ts';
import { ShowAsError, showAsGroupNamed } from '../../../../lib/auth/show-as.ts';
import { GROUPS_PATH } from '../../../../lib/paths.ts';
import { shq } from '../../../../lib/shell-quote/mod.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';
import { type GroupAttrs, isGroupNode } from '../../../../vfs/types/group.ts';
import { passwordReader } from './password-stdin.ts';
import { runInSession } from './run-in-session.ts';

/** The words before the group that make `show-as` change the sign-in rather than run a line, and the rest. */
const signInFlags = (args: string[]): { session: boolean; off: boolean; password?: string; rest: string[] } => {
  const flags: { session: boolean; off: boolean; password?: string } = { session: false, off: false };
  let at = 0;
  for (; at < args.length; at++) {
    const arg = args[at];
    if (arg === '--session') flags.session = true;
    else if (arg === '--off') flags.off = true;
    else if (arg.startsWith('--password=')) flags.password = arg.slice('--password='.length);
    else if (arg === '--password' && at + 1 < args.length) flags.password = args[++at];
    else break;
  }
  return { ...flags, rest: args.slice(at) };
};

/** The group `gid` as `show-as --session` names it, or undefined when there is none. */
const shownAsGroup = async (cmd: Command, gid: number | undefined): Promise<ShownAsGroup | undefined> => {
  if (gid === undefined) return undefined;
  const groups = await cmd.sys.vfs.children<GroupAttrs>(ADMIN_ACCESS, GROUPS_PATH);
  const entry = groups.find((each) => isGroupNode(each.node) && each.node.attrs.gid === gid);
  if (!entry) return undefined;
  return { groupname: entry.name, gid, ...(entry.node.attrs.title ? { title: entry.node.attrs.title } : {}) };
};

/**
 * `show-as --session <group>`, `show-as --off --session`: the sign-in, every page and terminal of
 * it, shows things as the group, or everything again with the password. Without a group or `--off`,
 * it says which group the sign-in shows things as, if any.
 */
const changeSignIn = async (cmd: Command, flags: ReturnType<typeof signInFlags>): CmdReturn => {
  const [groupname, ...extra] = flags.rest;
  if (extra.length > 0 || (flags.off && groupname)) {
    await cmd.writeError('usage: show-as --session <group> | show-as --off --session [--password=-]\n');
    return 2;
  }
  if (!flags.off && !groupname) {
    const shown = await shownAsGroup(cmd, cmd.access.showAs);
    if (cmd.json) await cmd.writeJSON({ showAs: shown ?? null } satisfies SignInShownAs);
    else if (shown) await cmd.write(`${shown.groupname}\n`);
    return 0;
  }
  let handover: string | undefined;
  try {
    if (flags.off) {
      if (cmd.access.showAs === undefined) throw new Error('this does not show things as a group');
      const password = await passwordReader(cmd)(flags.password);
      handover = await cmd.stopShowingAs(password ?? await cmd.prompt('Password: ', 'secret', 'add --password=- and give it on stdin'), flags.session);
    } else {
      handover = await cmd.showAsSignIn(groupname, flags.session);
    }
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    await cmd.writeError(`show-as: ${error.message}\n`);
    return 1;
  }
  if (cmd.json) {
    const gid = flags.off ? undefined : (await cmd.sys.vfs.get<GroupAttrs>(ADMIN_ACCESS, join(GROUPS_PATH, groupname))).attrs.gid;
    await cmd.writeJSON({ showAs: (await shownAsGroup(cmd, gid)) ?? null, ...(handover ? { handover } : {}) } satisfies SignInShownAs & SessionHandover);
  } else {
    const what = flags.session ? 'This sign-in' : 'This shell';
    const off = `show-as --off${flags.session ? ' --session' : ''}`;
    await cmd.write(flags.off ? `${what} shows everything you may see again\n` : `${what} shows things as '${groupname}' until you sign out or run ${off}\n`);
  }
  return 0;
};

/**
 * Run a command line showing things as one of the caller's groups sees them (`Access.showAs`): it
 * reads only what that group alone may read and the caller may too, and writes nothing, so a
 * slideshow or a cast started from it leaves out whatever the group was never given. The line runs
 * in a shell of its own, on a session made for it and removed after, starting in the caller's
 * folder; what a screen or a device is given from it (`stream-page`, `stream-file`, a device's
 * `show`) keeps showing things so. With `--session` it changes the sign-in instead, every page and
 * terminal of it, until `--off` with the password: the laptop held up for the family to see.
 *
 *   show-as family stream-page '/slideshow?under=/albums/summer&slideshow=screen'
 *   show-as family ls /albums
 *   show-as --session family
 *   show-as --off --session --password=-
 */
export const showAs = async (cmd: Command): CmdReturn => {
  const flags = signInFlags(cmd.args);
  if (flags.session || flags.off || flags.password !== undefined) return await changeSignIn(cmd, flags);
  const [groupname, ...words] = cmd.args;
  if (!groupname || words.length === 0) {
    await cmd.writeError('usage: show-as <group> <command line> | show-as --session <group> | show-as --off --session\n');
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
  description:
    'Run a command line showing things as one of your groups sees them: only what that group may read, and you too, and no writes. For a slideshow or a cast that leaves out what the group was never given. With --session, the whole sign-in shows things so until --off, which asks for your password',
  args: [
    { name: 'group', type: 'group' as const, description: 'one of your groups, neither admin nor a private group', optional: true },
    { name: 'line', type: 'string' as const, description: 'the command line, as one argument or as its words; none with --session', optional: true },
  ],
  flags: [
    {
      name: 'session',
      type: 'bool' as const,
      description: "show things as the group in the session's sign-in, every page and terminal of it, until --off; without a group, say which it shows things as",
      writes: true,
    },
    {
      name: 'off',
      type: 'bool' as const,
      description: 'show everything you may see again, after entering your password',
      writes: true,
    },
    {
      name: 'password',
      type: 'string' as const,
      description: 'with --off: your own password, or - to read it from stdin; prompts if not given',
    },
  ],
  examples: [
    'show-as family ls /albums',
    "show-as family stream-page '/slideshow?under=/albums/summer&slideshow=screen'",
    'show-as family stream-file /albums/summer/IMG_0042.jpg',
    'show-as --session family',
    'show-as --off --session',
  ],
};
