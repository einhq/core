/**
 * What a new username or group name carries along. Ownership, access lists, the audit trail and who
 * made what go by uid and gid, which stay. What goes by the name is moved: a node named after it, with
 * every softlink to it or into it re-pointed, the settings that name it, the groups a module is
 * kept to, the saved mounts that name it, and what modules keep by name, which their `renamed-*` commands rewrite.
 */
import { join } from '@std/path';
import { ADMIN_ACCESS } from '../../../../lib/access/mod.ts';
import type { ConfigEntry } from '../../../../lib/config/mod.ts';
import { accountNameProblem } from '../../../../lib/api/users.ts';
import { BASHRC_GROUPS_PATH, ETC_PATH, groupHomePath, GROUPS_PATH, MODULE_GROUPS_PATH, USERS_PATH } from '../../../../lib/paths.ts';
import { shq } from '../../../../lib/shell-quote/mod.ts';
import { readModuleGroups, writeModuleGroups } from '../../../../modules/audience.ts';
import { commandsNamed } from '../../../shell/command-lookup.ts';
import type { Command } from '../../command.ts';
import { renameGroupInFstab } from '../vfs/fstab.ts';
import { resolveEntries } from '../config/store.ts';

/** A node to move, from one path to another. */
type Move = { from: string; to: string };

const exists = (cmd: Command, path: string): Promise<boolean> => cmd.sys.vfs.exists(ADMIN_ACCESS, path, { follow: false });

/** Says a line on stderr, and keeps it for the answer. */
type Warn = (line: string) => Promise<void>;

/** A `Warn` for one rename, and the lines it was given. */
export const warnings = (cmd: Command): { lines: string[]; warn: Warn } => {
  const lines: string[] = [];
  return {
    lines,
    warn: async (line) => {
      lines.push(line);
      await cmd.writeError(`${line}\n`);
    },
  };
};

/** Why `name` cannot be given to an account or a group, or undefined when it can: it is no name, or something has it. */
export const newNameProblem = async (cmd: Command, name: string): Promise<string | undefined> => {
  const problem = accountNameProblem(name);
  if (problem) return problem;
  if (await exists(cmd, join(USERS_PATH, name))) return `user '${name}' already exists`;
  if (await exists(cmd, join(GROUPS_PATH, name))) return `group '${name}' already exists`;
  for (const path of [join(cmd.env.HOMES_PATH, name), groupHomePath(name)]) {
    if (await exists(cmd, path)) return `'${path}' already exists`;
  }
  return undefined;
};

/** The group's node with its memberships, its home and its shell setup, those there are, as moves from its name to the new one. */
export const groupMoves = async (cmd: Command, from: string, to: string): Promise<Move[]> => {
  const moves = [
    { from: join(GROUPS_PATH, from), to: join(GROUPS_PATH, to) },
    { from: groupHomePath(from), to: groupHomePath(to) },
    { from: join(BASHRC_GROUPS_PATH, from), to: join(BASHRC_GROUPS_PATH, to) },
  ];
  const there = await Promise.all(moves.map((move) => exists(cmd, move.from)));
  return moves.filter((_, index) => there[index]);
};

/** Make the moves, never onto a taken name, and answer how many softlinks followed them. Throws what any of them failed with. */
export const makeMoves = async (cmd: Command, moves: Move[]): Promise<number> => {
  let relinked = 0;
  const failed: string[] = [];
  for (const [index, outcome] of (await cmd.sys.vfs.renameMany(cmd.access, moves, { failIfExists: true })).entries()) {
    if (outcome.status === 'fulfilled') relinked += outcome.value.relinked;
    else failed.push(`cannot move '${moves[index].from}' to '${moves[index].to}': ${outcome.reason instanceof Error ? outcome.reason.message : outcome.reason}`);
  }
  if (failed.length > 0) throw new Error(failed.join('; '));
  return relinked;
};

/** The comma-separated groups `value` names, with `from` written `to`. */
const renameInList = (value: string, from: string, to: string): string => value.split(',').map((name) => name.trim()).map((name) => name === from ? to : name).join(',');

/**
 * Write the new name in the system settings whose value is the old one: those that hold a user or a
 * group, by `kind`, and for a group the list of groups a new account joins. Answers their keys; one
 * that could not be written is a warning, and so are settings that cannot be read.
 */
export const renameInSettings = async (cmd: Command, warn: Warn, kind: 'user' | 'group', from: string, to: string): Promise<string[]> => {
  const renamed: string[] = [];
  let entries: ConfigEntry[];
  try {
    entries = await resolveEntries(cmd);
  } catch (error) {
    await warn(`warning: the settings cannot be read, and may still name '${from}': ${(error as Error).message}`);
    return renamed;
  }
  for (const entry of entries) {
    if (entry.scope !== 'system') continue;
    const value = entry.type === kind && entry.value === from
      ? to
      : kind === 'group' && entry.key === 'CFG_DEFAULT_USER_GROUPS' && entry.value.split(',').some((name) => name.trim() === from)
      ? renameInList(entry.value, from, to)
      : undefined;
    if (value === undefined) continue;
    const set = await cmd.execute(`config-set ${entry.key} ${shq(value)}`);
    if (set.code === 0) renamed.push(entry.key);
    else await warn(`warning: the setting ${entry.key} still names '${from}': ${set.stderr.trim()}`);
  }
  return renamed;
};

/** Write the new name of a group in the files that keep modules to groups. Answers the modules. */
export const renameInModuleGroups = async (cmd: Command, from: string, to: string): Promise<string[]> => {
  const files = await exists(cmd, MODULE_GROUPS_PATH) ? await cmd.sys.vfs.children(ADMIN_ACCESS, MODULE_GROUPS_PATH) : [];
  const renamed: string[] = [];
  for (const { name: file } of files) {
    if (!file.endsWith('.groups')) continue;
    const module = file.slice(0, -'.groups'.length);
    const groups = await readModuleGroups(cmd.sys.vfs, module);
    if (!groups.includes(from)) continue;
    await writeModuleGroups(cmd.sys.vfs, module, groups.map((name) => name === from ? to : name));
    renamed.push(module);
  }
  return renamed;
};

/** Write the new name of a group in `/etc/fstab`, in the mounts it may read or write. Answers their mount points. */
export const renameInMounts = (cmd: Command, from: string, to: string): Promise<string[]> => renameGroupInFstab(cmd.sys.vfs, ADMIN_ACCESS, join(ETC_PATH, 'fstab'), from, to);

/** What a module's command that follows a rename is called, its own name after the dash. */
const RENAMED_PREFIX = 'renamed-';

/**
 * Have each `renamed-*` command on `PATH` write the new name in what its module keeps by the old one,
 * one after the other, once everything that goes by the name is moved: `renamed-<x> user|group <from> <to>`.
 * Answers what follows the dash of those that did, and passes each line they say on stderr on as a
 * warning: what a person has to change. One that fails is a warning with the line that runs it again,
 * since the rename itself is made.
 */
export const renameInModules = async (cmd: Command, warn: Warn, kind: 'user' | 'group', from: string, to: string): Promise<string[]> => {
  const renamed: string[] = [];
  for (const command of await commandsNamed(cmd.sys.vfs, cmd.access, cmd.env.PATH ?? '', RENAMED_PREFIX)) {
    const line = `${command} ${kind} ${shq(from)} ${shq(to)}`;
    const run = await cmd.execute(line);
    if (run.code === 0) {
      renamed.push(command.slice(RENAMED_PREFIX.length));
      for (const said of run.stderr.split('\n')) if (said.trim()) await warn(said.trim());
    } else await warn(`warning: what ${command} keeps still names '${from}': ${run.stderr.trim() || `exit ${run.code}`}; run it again with: ${line}`);
  }
  return renamed;
};
