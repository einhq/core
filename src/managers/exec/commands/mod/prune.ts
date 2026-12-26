import { PIPELINES_PATH, SERVICES_PATH, WWW_PATH } from '../../../../lib/paths.ts';
import { join } from '@std/path';
import { ADMIN_ACCESS } from '../../../../lib/access/mod.ts';
import type { Command } from '../../command.ts';
import { removePathLine } from './path-line.ts';
import { writeModuleGroups } from '../../../../modules/audience.ts';
import { awayFolder } from '../../../../modules/away.ts';
import { unlinkModuleFiles } from './module-links.ts';

/**
 * Forget modules whose code the deployment dropped, and find the installed ones whose folder is away.
 *
 * A module is a link under `/usr/modules` into wherever its code lives. When a deploy drops a
 * module, the link is left pointing at nothing, and everything `mod setup` registered for it
 * stays: its bin/ line in `/etc/bashrc` or its groups', its services — enabled, so every boot tries
 * to start them — its pipeline definitions, its `/var/www` and navigation links. And a registration
 * that points outside a module reads as an operator's to `mod setup`, so another module could
 * never take over its name.
 *
 * Only a *link whose target is missing* counts as gone — a real directory without a readable
 * mod.json may be a module half way through an install, and is left alone. So is a module
 * `mod install` put in place, which only `mod remove` drops: its folder is away (`awayFolder`), and
 * undoing what it registered would make a module kept to groups everyone's once it is back, start
 * the services an administrator disabled, and cancel the work its pipelines and automations wait on.
 *
 * Returns the names `pruned`, and the folders of those `away` by name.
 */
export const pruneVanishedModules = async (cmd: Command): Promise<{ pruned: string[]; away: Map<string, string> }> => {
  const modulesPath = cmd.env.MOD_PATH;
  let entries;
  try {
    entries = await cmd.sys.vfs.children(cmd.access, modulesPath, { readlink: true });
  } catch {
    return { pruned: [], away: new Map() };
  }

  const pruned: string[] = [];
  const away = new Map<string, string>();
  for (const entry of entries) {
    if (typeof entry.node.props.softlink !== 'string') continue;
    const modulePath = join(modulesPath, entry.name);
    const folder = await awayFolder(cmd.sys.vfs, entry.name);
    if (folder !== undefined) {
      away.set(entry.name, folder);
      continue;
    }
    if (await cmd.sys.vfs.exists(cmd.access, modulePath)) continue;

    await undoRegistrations(cmd, entry.name, modulePath);
    try {
      await cmd.sys.vfs.unlink(ADMIN_ACCESS, modulePath, modulesPath, { readlink: true });
    } catch (error) {
      await cmd.writeError(`  failed to unlink ${modulePath}: ${(error as Error).message}\n`);
      continue;
    }
    pruned.push(entry.name);
    if (!cmd.json) await cmd.write(`mod setup: module '${entry.name}' is gone, removed what it had registered\n`);
  }
  return { pruned, away };
};

/**
 * Undo what `mod setup` registered for the module `name` when its directory is not there to say what
 * that was: whatever points into `modulePath`, its link under `/usr/modules`. Best-effort per
 * registration, like `mod remove`.
 */
export const undoRegistrations = async (cmd: Command, name: string, modulePath: string): Promise<void> => {
  const prefix = `${modulePath}/`;

  // Services: a link into the module's services/, or a wrapper whose start.sh is one.
  const available = join(cmd.env.SERVICES_PATH || SERVICES_PATH, 'available');
  const wrapperRoot = join(cmd.env.ETC_PATH, 'service-scripts');
  try {
    for (const service of await cmd.sys.vfs.children(cmd.access, available, { readlink: true })) {
      const target = service.node.props.softlink;
      if (typeof target !== 'string') continue;

      const wrapperDir = join(wrapperRoot, service.name);
      let owned = target.startsWith(prefix);
      if (!owned && target === wrapperDir) {
        try {
          const start = await cmd.sys.vfs.get(cmd.access, join(wrapperDir, 'start.sh'), { follow: false });
          owned = typeof start.props.softlink === 'string' && start.props.softlink.startsWith(prefix);
        } catch {
          // No wrapper: nothing says it was this module's.
        }
      }
      if (!owned) continue;

      await cmd.execute(`service stop ${service.name}`); // ignore: it cannot be running
      await cmd.execute(`service disable ${service.name}`);
      const res = await cmd.execute(`service remove ${service.name}`);
      if (res.code !== 0) await cmd.writeError(`  service remove ${service.name}: ${res.stderr}`);
      if (target === wrapperDir) await cmd.execute(`rm -rf ${wrapperDir}`);
    }
  } catch {
    // No services registered at all.
  }

  // Pipeline definitions: links back into the module's pipelines/.
  const definitions = join(cmd.env.PIPELINES_PATH || PIPELINES_PATH, 'definitions');
  try {
    for (const definition of await cmd.sys.vfs.children(cmd.access, definitions, { readlink: true })) {
      const target = definition.node.props.softlink;
      if (typeof target !== 'string' || !target.startsWith(prefix)) continue;
      const res = await cmd.execute(`pipeline undefine ${definition.name}`);
      if (res.code !== 0) await cmd.writeError(`  pipeline undefine ${definition.name}: ${res.stderr}`);
    }
  } catch {
    // No pipelines defined at all.
  }

  // The bin/ line in /etc/bashrc or its groups', and the groups it was kept to.
  await removePathLine(cmd, join(modulePath, 'bin'));
  try {
    await writeModuleGroups(cmd.sys.vfs, name, []);
  } catch (error) {
    await cmd.writeError(`  failed to forget the groups of ${name}: ${(error as Error).message}\n`);
  }

  await unlinkModuleFiles(cmd, name, modulePath);

  // The /var/www link, named after the module.
  const www = cmd.env.WWW_PATH || WWW_PATH;
  const linkPath = join(www, name);
  try {
    const link = await cmd.sys.vfs.get(ADMIN_ACCESS, linkPath, { follow: false });
    if (typeof link.props.softlink === 'string' && link.props.softlink.startsWith(prefix)) await cmd.sys.vfs.unlink(ADMIN_ACCESS, linkPath, www, { readlink: true });
  } catch {
    // Not linked.
  }
};
