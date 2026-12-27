/**
 * repairs — mend by itself, once, what an earlier release stored wrong.
 *
 *   repairs list         every repair core and the modules have, and how each went here
 *   repairs run          run those that are due, one at a time: what the `repairs` service does
 *   repairs run <name>   run one now, whatever is kept of it; one that asks is given its yes
 *   repairs skip <name>  leave one be, for good
 *
 * A repair is declared (`RepairDecl`) in core or in a module's `mod.json`, and is run after the update
 * that brings it, when nothing is kept of it yet. A new installation runs them all and they find
 * nothing. One stopped half-way leaves nothing kept and is run again at the next start. One that failed is tried
 * again after a wait that grows, and is then `health`'s to tell, as is one a person has to decide on.
 */

import { ADMIN_ACCESS, isAdmin } from '../../../../lib/access/mod.ts';
import { parseArgs } from '../../../../lib/args/mod.ts';
import type { HealthCheck, RepairEntry } from '../../../../lib/api/system.ts';
import { CORE_OWNER, CORE_REPAIRS, readRepairRecords, type RepairDecl, type RepairRecord, validateRepairs, writeRepairRecord } from '../../../../lib/repairs/mod.ts';
import { STEP_EXIT_TEMPORARY } from '../../../../lib/step-exit.ts';
import { readManifests, resolveSetupOrder } from '../../../../modules/order.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';

const USAGE = 'Usage: repairs <list|run|skip> [<name>]';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** How long after each failure in a row a repair is tried again; after the last it waits for a person. */
const RETRY_AFTER_MS = [HOUR_MS, 6 * HOUR_MS, DAY_MS];

/** How often one that asks counts again what there is to mend. */
const RECOUNT_AFTER_MS = DAY_MS;

/** What a shell answers for a command it does not find: its module is not set up, now. */
const EXIT_NOT_FOUND = 127;

/** The longest last line kept of what a repair said. */
const SAID_MAX = 300;

type Repair = RepairDecl & { name: string };

/** What each EiN of this process that runs repairs is at: a repair's name, or none between two. */
const running = new WeakMap<object, string>();

/** Every repair there is, core's first and a module's after those of the modules it depends on. */
const allRepairs = async (cmd: Command): Promise<Repair[]> => {
  const named = (owner: string, repairs: RepairDecl[]) => repairs.map((repair) => ({ ...repair, name: `${owner}/${repair.id}` }));
  const manifests = await readManifests(cmd.sys.vfs, ADMIN_ACCESS, cmd.env.MOD_PATH);
  return [
    ...named(CORE_OWNER, CORE_REPAIRS),
    ...resolveSetupOrder(manifests).order.flatMap((module) => {
      const declared = manifests.get(module)?.repairs;
      return validateRepairs(declared).length > 0 ? [] : named(module, declared ?? []);
    }),
  ];
};

const lastLine = (text: string): string | undefined => text.trim().split('\n').at(-1)?.trim().slice(0, SAID_MAX) || undefined;

/** How much a repair that asks says there is to mend. */
const countOf = (stdout: string, key: string): number => {
  const count = JSON.parse(stdout)?.[key];
  if (typeof count !== 'number') throw new Error(`its answer has no number '${key}'`);
  return count;
};

/** Run `repair`, or with `asks` and no yes only count for it: what to keep of it, or undefined when it was stopped. */
const runOne = async (cmd: Command, repair: Repair, before: RepairRecord | undefined, yes: boolean): Promise<RepairRecord | undefined> => {
  const counts = repair.asks !== undefined && !yes;
  const { code, stdout, stderr } = await cmd.execute(counts ? `JSON_OUTPUT=1; ${repair.asks!.command}` : `JSON_OUTPUT=0; ${repair.command}`);
  if (cmd.interrupted || code === 130 || code === 143) return undefined;

  const at = Date.now();
  const comesBack = repair.everyDays ? { next: at + repair.everyDays * DAY_MS } : {};
  let said = lastLine(code === 0 ? stdout : stderr || stdout);
  if (code === 0) {
    if (!counts) return { state: 'done', at, ...comesBack, said };
    try {
      const count = countOf(stdout, repair.asks!.count);
      return count > 0 ? { state: 'asks', at, next: at + RECOUNT_AFTER_MS, count } : { state: 'done', at };
    } catch (error) {
      said = error instanceof Error ? error.message : String(error);
    }
  }
  if (code === STEP_EXIT_TEMPORARY || code === EXIT_NOT_FOUND) return { state: 'waiting', at, next: at, ...(before?.failures ? { failures: before.failures } : {}), said };
  const failures = (before?.failures ?? 0) + 1;
  const wait = RETRY_AFTER_MS[failures - 1];
  return wait === undefined ? { state: 'failed', at, ...comesBack, failures, said } : { state: 'waiting', at, next: at + wait, failures, said };
};

const isDue = (record: RepairRecord | undefined, now: number): boolean => record === undefined || (record.next !== undefined && record.next <= now);

/** Whether nothing `repair` goes after is still to be run: one that failed is waited for as long as it is tried again. */
const isItsTurn = (repair: Repair, repairs: Repair[], records: Record<string, RepairRecord>): boolean =>
  (repair.after ?? []).every((name) => !repairs.some((other) => other.name === name) || (records[name] !== undefined && records[name].state !== 'waiting'));

const entryOf = (repair: Repair, record: RepairRecord | undefined, now?: string): RepairEntry => ({
  name: repair.name,
  description: repair.description,
  command: repair.command,
  state: now === repair.name ? 'running' : record?.state ?? 'waiting',
  ...(record ? { at: record.at } : {}),
  ...(record?.count !== undefined ? { count: record.count } : {}),
  ...(record?.said ? { said: record.said } : {}),
});

/** The repairs that need a person: failed for good, or theirs to decide on. An administrator's to see. */
export const repairChecks = async (cmd: Command): Promise<HealthCheck[]> => {
  if (!isAdmin(cmd.access)) return [];
  const records = await readRepairRecords(cmd.sys.vfs);
  if (!Object.values(records).some(({ state }) => state === 'asks' || state === 'failed')) return [];
  return (await allRepairs(cmd)).flatMap((repair): HealthCheck[] => {
    const record = records[repair.name];
    const choice = `\`repairs run ${repair.name}\` does it, \`repairs skip ${repair.name}\` leaves it`;
    if (record?.state === 'asks') {
      return [{
        name: `repair ${repair.name}`,
        state: 'fail',
        reason: `${record.count} to decide on, which \`${repair.asks?.command}\` tells of. ${repair.description}. ${choice}`,
      }];
    }
    if (record?.state === 'failed') {
      return [{ name: `repair ${repair.name}`, state: 'fail', reason: `it failed ${record.failures} times: ${record.said ?? 'it said nothing'}. ${choice}` }];
    }
    return [];
  });
};

export const repairs = async (cmd: Command): CmdReturn => {
  const [sub, name] = parseArgs(cmd.args)._.map(String);
  const { vfs } = cmd.sys;
  const fail = async (message: string) => {
    await cmd.writeError(`repairs: ${message}\n`);
    return 1;
  };
  if (!isAdmin(cmd.access)) return await fail('administrators only');
  if (!['list', 'run', 'skip'].includes(sub) || (sub === 'skip' && !name)) return await fail(USAGE);

  const all = await allRepairs(cmd);
  const named = name ? all.find((repair) => repair.name === name) : undefined;
  if (name && !named) return await fail(`${name}: no such repair; \`repairs list\` names them`);

  if (sub === 'skip') {
    if (running.get(vfs) === name) return await fail(`${name} is running now`);
    await writeRepairRecord(vfs, name, { state: 'skipped', at: Date.now() });
  }

  if (sub === 'run') {
    const busy = running.get(vfs);
    if (busy !== undefined) {
      if (!named) return 0;
      return await fail(`${busy || 'another'} is running now; try again when it is done`);
    }
    running.set(vfs, '');
    try {
      for (const repair of named ? [named] : all) {
        if (cmd.interrupted) return 130;
        const records = await readRepairRecords(vfs);
        if (!named && !(isDue(records[repair.name], Date.now()) && isItsTurn(repair, all, records))) continue;
        running.set(vfs, repair.name);
        if (!cmd.json) await cmd.writeLn(`${repair.name}: ${repair.command}`);
        const record = await runOne(cmd, repair, records[repair.name], named !== undefined);
        if (!record) return 130;
        await writeRepairRecord(vfs, repair.name, record);
        if (!cmd.json) await cmd.writeLn(`${repair.name}: ${record.state}${record.count ? `, ${record.count} to decide on` : ''}${record.said ? `: ${record.said}` : ''}`);
        if (named && record.state !== 'done') return await fail(`${repair.name}: ${record.said ?? 'it failed'}`);
      }
    } finally {
      running.delete(vfs);
    }
  }

  const records = await readRepairRecords(vfs);
  const entries = (named ? [named] : all).map((repair) => entryOf(repair, records[repair.name], running.get(vfs)));
  if (cmd.json) await cmd.writeJSON(entries satisfies RepairEntry[]);
  else if (sub === 'list') {
    for (const entry of entries) {
      await cmd.writeLn(`${entry.name}  ${entry.state}${entry.at ? ` ${new Date(entry.at).toISOString()}` : ''}${entry.said ? `  ${entry.said}` : ''}`);
      await cmd.writeLn(`  ${entry.description} (${entry.command})`);
    }
  } else if (sub === 'skip') await cmd.writeLn(`${name} is left be`);
  return 0;
};

repairs.spec = {
  name: 'repairs',
  admin: true,
  effect: 'read' as const,
  description: 'List what mends data an earlier release stored wrong, which EiN runs by itself once after an update, run one now, or leave one be',
  args: [
    { name: 'subcommand', type: 'string' as const, writes: ['run', 'skip'], description: 'list | run | skip' },
    { name: 'name', type: 'string' as const, optional: true, description: 'the repair, as list names it (core/hidden); run without one runs those that are due' },
  ],
  flags: [],
  examples: ['repairs list', 'repairs run core/hidden', 'repairs skip core/hidden'],
  returns: 'each repair, with its state: waiting, running, done, asks (yours to decide on, with how much there is), failed or skipped, and since when.',
};
