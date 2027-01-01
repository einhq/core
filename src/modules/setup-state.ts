import type { Access } from '../lib/access/types.ts';
import type { ModuleSetup } from '../lib/api/mod.ts';
import type { ModuleVFS } from '../vfs/node-vfs.ts';
import { mayUseModule } from './audience.ts';

/** Why a setup failed. */
export type SetupProblem = {
  text: string;
  /** Set when the text tells of other modules: their names, and what is said in its place to someone who may not use them all. */
  about?: { modules: string[]; kept: string };
};

/**
 * How each module's last `mod setup` in this process went.
 *
 * A module is installed when its directory is under `/usr/modules`, but it works only once setup
 * has put its bins on PATH, registered its settings and started its services — and `mod setup
 * --all` at boot carries on past a module that fails, so an installed module can sit there doing
 * nothing with only a log line to say so. In memory like the settings and contributions tables:
 * setup runs at every boot, and what it said last boot says nothing about this one.
 */
const byModule = new Map<string, { at: number; problems: SetupProblem[] }>();

/** Record a setup's outcome; `problems` empty means it completed. */
export const recordModuleSetup = (name: string, problems: SetupProblem[]): void => {
  byModule.set(name, { at: Date.now(), problems });
};

/** Whether the last setup completed and when it ran, or undefined when the module has not been set up in this process. */
export const moduleSetupOf = (name: string): Pick<ModuleSetup, 'ok' | 'at'> | undefined => {
  const setup = byModule.get(name);
  return setup && { ok: setup.problems.length === 0, at: setup.at };
};

/** The last setup's outcome as `access` is told it: a problem that tells of a module it may not use is said without that module's version or folder. */
export const moduleSetupFor = async (vfs: ModuleVFS, access: Access, name: string): Promise<ModuleSetup | undefined> => {
  const setup = byModule.get(name);
  if (!setup) return undefined;
  const problems: string[] = [];
  for (const { text, about } of setup.problems) {
    const usable = await Promise.all((about?.modules ?? []).map((module) => mayUseModule(vfs, access, module)));
    problems.push(about && usable.includes(false) ? about.kept : text);
  }
  return { ok: problems.length === 0, at: setup.at, problems };
};

/** The names of the modules whose last setup failed. */
export const failedModuleSetups = (): string[] => [...byModule].filter(([, setup]) => setup.problems.length > 0).map(([name]) => name).sort((a, b) => a.localeCompare(b));

/** Forget a removed module. */
export const forgetModuleSetup = (name: string): void => {
  byModule.delete(name);
};
