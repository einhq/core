import { join } from '@std/path';
import { toText } from '@std/streams/to-text';
import { ADMIN_ACCESS } from '../lib/access/constants.ts';
import { MOD_INSTALL_PATH, MOD_PATH } from '../lib/paths.ts';
import type { ModuleVFS, NodeVFS } from '../vfs/node-vfs.ts';
import { NodeNotFoundError } from '../vfs/errors.ts';
import { MOD_JSON_NAME, type ModuleManifest } from './types.ts';

/**
 * The folder `mod install` put the module `name` in, when the module is away: linked there, and no
 * module in it, as when the disk it is on is not mounted. Only `mod remove` drops an installed
 * module, so one that is away is still installed, and keeps what it had registered and whom it is for.
 *
 * It looks as the administrator, whoever asks, so only where modules are and never where the
 * caller's `$MOD_PATH` says. A read that fails, as while the database is away, throws.
 */
export const awayFolder = async (vfs: ModuleVFS, name: string): Promise<string | undefined> => {
  const folder = join(MOD_INSTALL_PATH, name);
  let target;
  try {
    target = (await vfs.get(ADMIN_ACCESS, join(MOD_PATH, name), { follow: false })).props.softlink;
  } catch (error) {
    if (error instanceof NodeNotFoundError) return undefined;
    throw error;
  }
  return target === folder && !await vfs.exists(ADMIN_ACCESS, join(folder, MOD_JSON_NAME)) ? folder : undefined;
};

/** What the module in the folder `modulePath` depends on: nothing without a mod.json that parses. A read that fails throws. */
const dependenciesOf = async (vfs: NodeVFS, modulePath: string): Promise<string[]> => {
  const path = join(modulePath, MOD_JSON_NAME);
  if (!await vfs.exists(ADMIN_ACCESS, path)) return [];
  const handle = await vfs.open(ADMIN_ACCESS, path, { mode: 'r' });
  let text;
  try {
    text = await toText(handle.readable);
  } finally {
    await handle.close();
  }
  try {
    return Object.keys((JSON.parse(text) as ModuleManifest).dependencies ?? {});
  } catch {
    return [];
  }
};

/**
 * The module that is away (`awayFolder`) among those the module in the folder `modulePath` depends on,
 * directly or through another: without its code and commands the dependent's do not work either.
 * A read that fails throws, so that it is never taken for every module being there.
 */
export const awayDependency = async (vfs: NodeVFS, modulePath: string, seen: Set<string> = new Set()): Promise<string | undefined> => {
  for (const name of await dependenciesOf(vfs, modulePath)) {
    if (seen.has(name)) continue;
    seen.add(name);
    if (await awayFolder(vfs, name) !== undefined) return name;
    const further = await awayDependency(vfs, join(MOD_PATH, name), seen);
    if (further !== undefined) return further;
  }
  return undefined;
};

/** Why a module whose `folder` is away does not work, and what to do about it. */
export const awayProblem = (name: string, folder: string): string =>
  `there is no module in its folder ${folder}: put it back and restart EiN, install it again with mod install, or drop it with mod remove ${name}`;
