import { dirname } from '@std/path';
import type { ModuleVFS } from '../../vfs/node-vfs.ts';
import { NODE_TYPE_DIRECTORY } from '../../vfs/types/directory.ts';
import { NODE_TYPE_FILE } from '../../vfs/types/file.ts';
import { ADMIN_ACCESS, ADMIN_GID, ADMIN_UID } from '../access/mod.ts';
import { REPAIRS_PATH } from '../paths.ts';
import type { RepairDecl, RepairRecord } from './types.ts';

export type { RepairDecl, RepairRecord } from './types.ts';

/** Who core's own repairs belong to, in their names. */
export const CORE_OWNER = 'core';

/** Core's own repairs, in the order they run. */
export const CORE_REPAIRS: RepairDecl[] = [
  {
    id: 'words-kept',
    description: 'Keeps from share links what is said of the files core up to 0.3.18 moved in among the documents with their folder',
    command: 'words-repair --apply',
    everyDays: 7,
  },
  {
    id: 'comments-kept',
    description: 'Closes the comments core up to 0.3.18 left readable by whoever has opened any share link',
    command: 'comments-repair --apply',
    everyDays: 7,
  },
  {
    id: 'tier',
    description: 'Moves copied versions core up to 0.3.14 left where they read as empty to the safe tier',
    command: 'tier-repair --apply',
    everyDays: 7,
  },
  {
    id: 'tier-names',
    description: 'Stores the tier of files core up to 0.3.23 called disk as safe, which it is called now',
    command: 'tier-rename --apply',
    everyDays: 7,
  },
  {
    id: 'etc-tier',
    description: 'Moves the files in /etc that core up to 0.3.23 kept among the originals into the database',
    command: 'tier-move --to db -r /etc',
  },
  {
    id: 'ui-tier',
    description: 'Moves the pages built for the Web UI, which core up to 0.3.23 kept among the originals, to the volatile tier',
    command: 'tier-move --to volatile -r /var/cache/ui',
  },
  {
    id: 'hidden',
    description: 'Hides what core up to 0.3.16 left in sight of what was added to a hidden folder; it cannot tell it from what somebody chose to show',
    command: 'hidden-repair --apply',
    asks: { command: 'hidden-repair -v', count: 'hidden' },
  },
];

/** What is wrong with the repairs a module declares, one reason per bad entry. */
export const validateRepairs = (declared: unknown): string[] => {
  if (declared === undefined) return [];
  if (!Array.isArray(declared)) return ['repairs must be an array'];
  const problems: string[] = [];
  const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
  const seen = new Set<string>();
  for (const repair of declared as Partial<RepairDecl>[]) {
    const id = isText(repair?.id) ? repair.id : '';
    if (!/^[a-z][a-z0-9-]*$/.test(id)) problems.push(`repair: invalid id '${id}' (lower case, digits, -)`);
    else if (seen.has(id)) problems.push(`repair '${id}' is declared twice`);
    else if (!isText(repair.description) || !isText(repair.command)) problems.push(`repair '${id}' needs a description and a command`);
    else if (repair.after !== undefined && !(Array.isArray(repair.after) && repair.after.every(isText))) problems.push(`repair '${id}': after must list repairs`);
    else if (repair.everyDays !== undefined && !(Number(repair.everyDays) >= 1)) problems.push(`repair '${id}': everyDays must be a number of days`);
    else if (repair.asks !== undefined && !(isText(repair.asks?.command) && isText(repair.asks?.count))) problems.push(`repair '${id}': asks needs a command and a count`);
    seen.add(id);
  }
  return problems;
};

/** The records in `text`, by the repairs' names; none when it does not read as records. */
const parse = (text: string): Record<string, RepairRecord> => {
  try {
    const value = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
};

/** What this installation keeps of its repairs, by name (`<owner>/<id>`). */
export const readRepairRecords = async (vfs: ModuleVFS): Promise<Record<string, RepairRecord>> => {
  if (!await vfs.exists(ADMIN_ACCESS, REPAIRS_PATH)) return {};
  const handle = await vfs.open(ADMIN_ACCESS, REPAIRS_PATH, { mode: 'r' });
  try {
    return parse(await new Response(handle.readable).text());
  } finally {
    await handle.close();
  }
};

/**
 * Keep `record` of the repair `name`. With the content of the database, so that one restored from a
 * backup knows what it has been through itself.
 */
export const writeRepairRecord = async (vfs: ModuleVFS, name: string, record: RepairRecord): Promise<void> => {
  const dir = dirname(REPAIRS_PATH);
  await vfs.ensure(ADMIN_ACCESS, NODE_TYPE_DIRECTORY, dirname(dir), 'lib');
  await vfs.ensure(ADMIN_ACCESS, NODE_TYPE_FILE, dir, 'repairs.json', {
    props: { uid: ADMIN_UID, gid: ADMIN_GID, mode: 0o600, tier: 'db' },
    attrs: { name: 'repairs.json', mimetype: 'application/json', size: 0 },
  });
  await vfs.rewrite(ADMIN_ACCESS, REPAIRS_PATH, (text) => `${JSON.stringify({ ...parse(text), [name]: record }, null, 2)}\n`);
};
