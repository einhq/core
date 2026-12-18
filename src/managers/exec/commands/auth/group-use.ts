import { join } from '@std/path';
import { ADMIN_ACCESS } from '../../../../lib/access/mod.ts';
import type { PrivateGroupUse, SessionHandover } from '../../../../lib/api/users.ts';
import { parseArgs } from '../../../../lib/args/mod.ts';
import { GROUPS_PATH } from '../../../../lib/paths.ts';
import { type GroupAttrs, isGroupNode } from '../../../../vfs/types/group.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';
import { passwordReader } from './password-stdin.ts';

/** The private groups the caller was in at sign-in, by name, and whether each is on. */
const privateGroupsOf = async (cmd: Command): Promise<PrivateGroupUse[]> => {
  const gids = cmd.access.privateGids ?? [];
  if (gids.length === 0) return [];
  const groups = await cmd.sys.vfs.children<GroupAttrs>(ADMIN_ACCESS, GROUPS_PATH);
  return groups
    .filter((entry) => isGroupNode(entry.node) && gids.includes(entry.node.attrs.gid))
    .map((entry) => ({
      groupname: entry.name,
      gid: entry.node.attrs.gid,
      ...(entry.node.attrs.title ? { title: entry.node.attrs.title } : {}),
      on: cmd.access.gids.includes(entry.node.attrs.gid),
    }))
    .sort((a, b) => a.groupname.localeCompare(b.groupname));
};

export const groupUse = async (cmd: Command): CmdReturn => {
  const flags = parseArgs(cmd.args, {
    boolean: ['session', 'off'],
    string: ['password'],
  });
  const groupname = flags._[0] as string | undefined;

  if (!groupname) {
    const groups = await privateGroupsOf(cmd);
    if (cmd.json) await cmd.writeJSON(groups);
    else for (const group of groups) await cmd.write(`${group.groupname}\t${group.on ? 'on' : 'off'}\n`);
    return 0;
  }

  let handover: string | undefined;
  try {
    if (flags.off) {
      handover = await cmd.privateGroupOff(groupname, flags.session);
    } else {
      const password = await passwordReader(cmd)(flags.password);
      handover = await cmd.privateGroupOn(groupname, password ?? await cmd.prompt('Password: ', 'secret', 'add --password=- and give it on stdin'), flags.session);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await cmd.writeError(`group use: ${message}\n`);
    return 1;
  }

  if (cmd.json) {
    const group = await cmd.sys.vfs.get<GroupAttrs>(ADMIN_ACCESS, join(GROUPS_PATH, groupname));
    await cmd.writeJSON(
      {
        groupname,
        gid: group.attrs.gid,
        ...(group.attrs.title ? { title: group.attrs.title } : {}),
        on: !flags.off,
        ...(handover ? { handover } : {}),
      } satisfies PrivateGroupUse & SessionHandover,
    );
  } else {
    const what = flags.session ? 'this sign-in' : 'this shell';
    const off = `group-use --off${flags.session ? ' --session' : ''} ${groupname}`;
    await cmd.write(flags.off ? `'${groupname}' is off in ${what}\n` : `'${groupname}' is on in ${what} until you sign out or run ${off}\n`);
  }

  return 0;
};

groupUse.spec = {
  name: 'group-use',
  effect: 'read' as const,
  description:
    'Turn a private group of yours on in this shell, or with --session the whole sign-in, after entering your password again, so what it holds shows; or off again. Without a group, list your private groups and whether each is on',
  args: [
    {
      name: 'groupname',
      type: 'group' as const,
      description: 'the private group to turn on or off',
      optional: true,
      writes: true,
    },
  ],
  flags: [
    {
      name: 'password',
      type: 'string' as const,
      description: 'your own password, or - to read it from stdin; prompts if not given',
    },
    {
      name: 'session',
      type: 'bool' as const,
      description: "the session's sign-in, every page and terminal of it, not just this shell's",
    },
    {
      name: 'off',
      type: 'bool' as const,
      description: 'turn the group off, which needs no password',
    },
  ],
  examples: [
    'group-use',
    'group-use --session me-private',
    'group-use --off --session me-private',
  ],
};
