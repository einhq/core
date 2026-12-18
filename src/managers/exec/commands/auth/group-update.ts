import type { GroupUpdated } from '../../../../lib/api/users.ts';
import { collectUnknownFlags, parseArgs, reportUnknownFlags } from '../../../../lib/args/mod.ts';
import { GroupAttrs, isGroupNode } from '../../../../vfs/types/group.ts';
import { privateGroupRefusal } from './group-admins.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';

export const groupUpdate = async (cmd: Command): CmdReturn => {
  const unknown: string[] = [];
  const flags = parseArgs(cmd.args, {
    string: ['title', 'description'],
    boolean: ['private'],
    unknown: collectUnknownFlags(unknown),
  });
  const groupname = flags._[0] as string;
  const title = flags.title;
  const description = flags.description;
  // Given as --private or --no-private; absent, the mark stays as it is.
  const makePrivate = cmd.args.some((arg) => /^--(no-)?private(=|$)/.test(arg)) ? flags.private === true : undefined;

  if (unknown.some((flag) => /^--gid(=|$)/.test(flag))) {
    await cmd.writeError("group update: a group's gid is set when it is created and cannot be changed\n");
    return 1;
  }
  if (await reportUnknownFlags(cmd, unknown)) return 1;

  if (!groupname) {
    await cmd.writeError('group update: missing group name\n');
    return 1;
  }

  const groupPath = `${cmd.env.GROUPS_PATH}/${groupname}`;

  try {
    const group = await cmd.sys.vfs.get<GroupAttrs>(cmd.access, groupPath);
    if (!group || !isGroupNode(group)) {
      await cmd.writeError(`group update: group '${groupname}' does not exist\n`);
      return 1;
    }

    if (makePrivate) {
      const refusal = await privateGroupRefusal(cmd.sys.vfs, groupname, group.attrs.gid);
      if (refusal) {
        await cmd.writeError(`group update: ${refusal}\n`);
        return 1;
      }
    }

    const updated: GroupUpdated['updated'] = {
      ...(title !== undefined ? { title } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(makePrivate !== undefined ? { private: makePrivate } : {}),
    };

    if (Object.keys(updated).length === 0) {
      await cmd.writeError('group update: no changes specified\n');
      return 1;
    }

    await cmd.sys.vfs.update<GroupAttrs>(cmd.access, groupPath, { attrs: updated });

    if (cmd.json) {
      await cmd.writeJSON({ groupname, updated } satisfies GroupUpdated);
    } else {
      await cmd.write(`Group '${groupname}' updated\n`);
    }

    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await cmd.writeError(`group update: ${message}\n`);
    return 1;
  }
};

groupUpdate.spec = {
  name: 'group-update',
  admin: true,
  effect: 'write' as const,
  description: "Update a group's title or description, or make it private or not; its gid is fixed when it is created",
  args: [
    {
      name: 'groupname',
      type: 'group' as const,
      description: 'name of the group to update',
    },
  ],
  flags: [
    {
      name: 'title',
      type: 'string' as const,
      description: 'set display title',
    },
    {
      name: 'description',
      type: 'string' as const,
      description: 'set description',
    },
    {
      name: 'private',
      type: 'bool' as const,
      description:
        "make it private, off in every sign-in until a member turns it on with group-use, which takes it out of its members' sign-ins at once; --no-private makes it an ordinary group again, on in them at once",
    },
  ],
};
