import { parseArgs } from '../../../../lib/args/mod.ts';
import { ETC_PATH, PIPELINES_PATH, SERVICES_PATH, WWW_PATH } from '../../../../lib/paths.ts';
import { basename, dirname, join } from '@std/path';
import { toText } from '@std/streams/to-text';
import { shq } from '../../../../lib/shell-quote/mod.ts';
import { ADMIN_ACCESS, ADMIN_GROUPNAME } from '../../../../lib/access/mod.ts';
import { registerConfigOptions } from '../../../../lib/config/registry.ts';
import { contributionsOf, registerContributions } from '../../../../lib/contributions/registry.ts';
import { ensureArchiveRoots } from '../../../../lib/contributions/roots.ts';
import { manifestConfigOptions, readManifests, readModJson, resolveSetupOrder, validateManifest } from '../../../../modules/mod.ts';
import { clearCommandLookupCache } from '../../../shell/command-lookup.ts';
import { clearTsCommandCache } from '../../../shell/ts-command-loader.ts';
import { NODE_TYPE_DIRECTORY } from '../../../../vfs/types/directory.ts';
import { parsePipeline } from '../../../pipeline/mod.ts';
import type { Command } from '../../command.ts';
import { CmdReturn } from '../../types.ts';
import { awayFolder, awayProblem } from '../../../../modules/away.ts';
import { placePathLine } from './path-line.ts';
import { pruneVanishedModules } from './prune.ts';
import { installEtcFiles } from './etc-files.ts';
import { linkModuleFiles } from './module-links.ts';
import { rebuildModulePages } from './module-pages.ts';
import { recordModuleSetup, type SetupProblem } from '../../../../modules/setup-state.ts';
import { clearModuleAudienceCache, readModuleGroups } from '../../../../modules/audience.ts';
import { groupGid } from '../../../../lib/auth/member-gids.ts';

/**
 * The YAML of the pipeline `name` that another installed module than the one at `except` ships, if
 * one does. A broken YAML is passed over: its own module's setup says what is wrong with it.
 */
const pipelineShippedElsewhere = async (cmd: Command, name: string, except: string): Promise<string | undefined> => {
  const modulesPath = cmd.env.MOD_PATH;
  for (const module of await cmd.sys.vfs.children(cmd.access, modulesPath).catch(() => [])) {
    const dir = join(modulesPath, module.name, 'pipelines');
    if (join(modulesPath, module.name) === except) continue;
    for (const child of await cmd.sys.vfs.children(cmd.access, dir).catch(() => [])) {
      if (!child.name.endsWith('.yaml') && !child.name.endsWith('.yml')) continue;
      const yamlPath = join(dir, child.name);
      try {
        const handle = await cmd.sys.vfs.open(cmd.access, yamlPath, { mode: 'r' });
        try {
          if (parsePipeline(await toText(handle.readable)).name === name) return yamlPath;
        } finally {
          await handle.close();
        }
      } catch {
        // Not a definition this can read.
      }
    }
  }
  return undefined;
};

/**
 * Set up every installed module, dependencies first: a module's setup fails when a dependency is
 * not set up yet. One whose folder is away fails too, and is left as it was set up last.
 */
const setupAll = async (cmd: Command): Promise<number> => {
  // First, so a module that took over a vanished one's service or pipeline name can claim it.
  const { pruned, away } = await pruneVanishedModules(cmd);
  const manifests = await readManifests(cmd.sys.vfs, cmd.access, cmd.env.MOD_PATH);
  const { order, cycles } = resolveSetupOrder(manifests);

  for (const cycle of cycles) {
    await cmd.writeError(`mod setup: dependency cycle, skipping: ${cycle.join(' -> ')}\n`);
    const problem: SetupProblem = {
      text: `dependency cycle: ${cycle.join(' -> ')}`,
      about: { modules: cycle, kept: 'dependency cycle with a module kept to groups you are not in' },
    };
    for (const name of cycle) recordModuleSetup(name, [problem]);
  }

  const failed: string[] = [];
  for (const [name, folder] of away) {
    failed.push(name);
    recordModuleSetup(name, [{ text: awayProblem(name, folder) }]);
    await cmd.writeError(`mod setup: module '${name}': ${awayProblem(name, folder)}; what it had registered is kept\n`);
  }
  for (const name of order) {
    try {
      const code = await setupOne(cmd, name);
      if (code !== 0) {
        failed.push(name);
        await cmd.writeError(`mod setup: module '${name}' failed; continuing with remaining modules\n`);
      }
    } catch (error) {
      failed.push(name);
      const message = error instanceof Error ? error.message : String(error);
      recordModuleSetup(name, [{ text: message }]);
      await cmd.writeError(`mod setup: module '${name}' failed: ${message}; continuing with remaining modules\n`);
    }
  }

  await rebuildModulePages(cmd);

  if (cmd.json) await cmd.writeJSON({ ok: failed.length === 0 && cycles.length === 0, setup: order, failed, pruned });
  // A module that fails to set up must not take the whole boot with it, but it must be visible.
  return failed.length > 0 || cycles.length > 0 ? 1 : 0;
};

export const modSetup = async (cmd: Command): CmdReturn => {
  const flags = parseArgs(cmd.args, { boolean: ['all'] });
  const [name] = flags._;

  if (flags.all) return await setupAll(cmd);

  if (!name) {
    await cmd.writeError('mod setup: missing module name\n');
    await cmd.writeError('usage: mod setup <name> | mod setup --all\n');
    return 1;
  }

  const code = await setupOne(cmd, name);
  await rebuildModulePages(cmd);
  if (code === 0 && cmd.json) await cmd.writeJSON({ ok: true });
  return code;
};

/**
 * How long a module's `setup.sh` may take: a download of what the module needs, Wine for a game
 * module's 97 MB say, and no more, since boot sets up every module and waits for each.
 */
const SETUP_SCRIPT_TIMEOUT_MS = 10 * 60_000;

/**
 * Set up one module, without rebuilding the modules' pages, which the caller does once for all it
 * sets up. Records how it went; 0 when it went through.
 */
export const setupOne = async (cmd: Command, name: string): Promise<number> => {
  // This module's bins are about to become findable. `$PATH` lookups are memoised with a short
  // TTL, and negative answers are memoised too, so drop them rather than make the caller wait it
  // out for a command that exists now.
  clearCommandLookupCache();

  // An upgrade replaces bins this process may already have loaded. Their staging is keyed on the
  // bin's mtime and size, which catches an edited bin on its own, but not a changed lib; setup
  // knows the module's whole code changed, so it drops them all.
  clearTsCommandCache();

  const modulePath = join(cmd.env.MOD_PATH, name);

  const away = await awayFolder(cmd.sys.vfs, name);
  if (away !== undefined) {
    recordModuleSetup(name, [{ text: awayProblem(name, away) }]);
    await cmd.writeError(`mod setup: module '${name}': ${awayProblem(name, away)}\n`);
    return 1;
  }

  if (!await cmd.sys.vfs.exists(cmd.access, modulePath)) {
    await cmd.writeError(`mod setup: module not found: ${modulePath}\n`);
    return 1;
  }

  const manifest = await readModJson(cmd.sys.vfs, cmd.access, modulePath);
  if (!manifest) {
    await cmd.writeError(`mod setup: no mod.json found in ${modulePath}\n`);
    return 1;
  }

  // Validate before touching anything. Setup puts bins on PATH and starts services, all live
  // immediately, so a module that cannot work must refuse rather than half-install.
  const { errors, warnings } = await validateManifest(cmd.sys.vfs, cmd.access, cmd.env.MOD_PATH, manifest);

  for (const warning of warnings) {
    await cmd.writeError(`mod setup: ${warning}\n`);
  }

  if (errors.length > 0) {
    for (const error of errors) {
      await cmd.writeError(`mod setup: ${error.text}\n`);
    }
    recordModuleSetup(name, errors);
    if (cmd.json) await cmd.writeJSON({ ok: false, errors: errors.map((error) => error.text) });
    return 1;
  }

  if (!cmd.json) await cmd.write(`Setting up module '${manifest.name}'...\n`);

  // Who it is for (`mod groups`): its groups that exist. One kept only to groups there are none of
  // is the administrators' alone.
  clearModuleAudienceCache();
  const kept = await readModuleGroups(cmd.sys.vfs, manifest.name);
  const groups: string[] = [];
  for (const group of kept) {
    if (await groupGid(cmd.sys.vfs, group) === undefined) await cmd.writeError(`mod setup: ${manifest.name}: kept to group ${group}, which there is not\n`);
    else groups.push(group);
  }
  if (kept.length > 0 && groups.length === 0) groups.push(ADMIN_GROUPNAME);
  if (!cmd.json && groups.length > 0) await cmd.write(`  for groups: ${groups.join(', ')}\n`);

  // What went wrong, for the log as it happens and for `mod list` afterwards.
  const problems: SetupProblem[] = [];
  const fail = async (message: string, about?: SetupProblem['about']) => {
    problems.push({ text: message.trim(), about });
    await cmd.writeError(`  ${message}`);
  };

  // Register the settings this module owns, so they appear in `config list` and
  // in the settings UI without core knowing what any of them mean.
  const declaredOptions = manifestConfigOptions(manifest);
  if (declaredOptions.length > 0) {
    const registered = registerConfigOptions(manifest.name, declaredOptions);
    if (!cmd.json && registered.length > 0) await cmd.write(`  settings: ${registered.join(', ')}\n`);
  }

  // What the module contributes to core's machinery: completable node types (in memory), the
  // store indexes its data is asked by and the archive roots its content lives under. Invalid
  // declarations are logged and none is used.
  const contributions = contributionsOf(manifest);
  const accepted = registerContributions(manifest.name, contributions);
  if (accepted && contributions.roots?.length) {
    try {
      const created = await ensureArchiveRoots(cmd.sys.vfs, contributions.roots);
      if (created.length && !cmd.json) await cmd.write(`  roots: ${created.join(', ')}\n`);
    } catch (error) {
      await cmd.writeError(`mod setup: ${manifest.name}: roots: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
  if (accepted && contributions.indexes?.length) {
    try {
      await cmd.sys.vfs.ensureAttrIndexes(cmd.access, contributions.indexes);
      if (!cmd.json) await cmd.write(`  indexes: ${contributions.indexes.map((index) => index.name).join(', ')}\n`);
    } catch (error) {
      await cmd.writeError(`mod setup: ${manifest.name}: indexes: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }

  // 1. Put its etc/ files in /etc, replacing those nobody has changed there
  for (const problem of await installEtcFiles(cmd, manifest, modulePath)) await fail(problem);

  // 2. Put bin/ on PATH: in /etc/bashrc, or for a module kept to groups in theirs
  const binPath = join(modulePath, 'bin');
  if (await cmd.sys.vfs.exists(cmd.access, binPath)) {
    try {
      await placePathLine(cmd, binPath, groups);
    } catch (error) {
      await cmd.writeError(`  failed to put bin/ on PATH: ${(error as Error).message}\n`);
      return 1;
    }
  }

  // 3. Register services. One registered for the first time is enabled; one already registered keeps
  // the enabled flag it has, so a service an administrator disabled stays disabled at the next boot.
  const servicesPath = join(modulePath, 'services');
  const registeredServicesPath = join(cmd.env.SERVICES_PATH || SERVICES_PATH, 'available');
  const wrapperRoot = join(cmd.env.ETC_PATH, 'service-scripts');
  const currentServiceNames = new Set<string>();
  if (await cmd.sys.vfs.exists(cmd.access, servicesPath)) {
    const children = await cmd.sys.vfs.children(cmd.access, servicesPath);

    for (const child of children) {
      const servicePath = join(servicesPath, child.name);
      const serviceName = child.name;
      currentServiceNames.add(serviceName);
      const known = await cmd.sys.vfs.exists(cmd.access, join(registeredServicesPath, serviceName), { follow: false });

      // `service add` takes a directory with a start.sh; a single script is wrapped in one.
      let add = `service add ${serviceName} ${servicePath}`;
      if (child.node.type !== NODE_TYPE_DIRECTORY) {
        const wrapperDir = join(wrapperRoot, serviceName);
        add = `mkdir -p ${wrapperDir} && ln -sf ${servicePath} ${wrapperDir}/start.sh && service add ${serviceName} ${wrapperDir}`;
      }
      const res = await cmd.execute(add);
      if (res.code !== 0) {
        await fail(`service add ${serviceName}: ${res.stderr}`);
        continue;
      }
      if (known) continue;

      const enabled = await cmd.execute(`service enable ${serviceName}`);
      if (enabled.code !== 0) {
        await fail(`service enable ${serviceName}: ${enabled.stderr}`);
      } else if (!cmd.json) {
        await cmd.write(`  Added and enabled service '${serviceName}'\n`);
      }
    }
  }

  // A registered service is a link under /etc/services/available back into the module's
  // services directory (or, for a single-script service, into a wrapper whose start.sh is). One
  // the module does not ship any more is retired, or every boot would try to start it. Only
  // services owned by this module are retired; one an operator registered with `service add` is
  // not ours to touch.
  if (await cmd.sys.vfs.exists(cmd.access, registeredServicesPath)) {
    const registered = await cmd.sys.vfs.children(cmd.access, registeredServicesPath, { readlink: true });
    for (const service of registered) {
      if (currentServiceNames.has(service.name)) continue;

      const target = service.node.props.softlink;
      if (typeof target !== 'string') continue;

      const wrapperDir = join(wrapperRoot, service.name);
      let owned = target.startsWith(`${servicesPath}/`);
      if (!owned && target === wrapperDir) {
        try {
          const start = await cmd.sys.vfs.get(cmd.access, join(wrapperDir, 'start.sh'), { follow: false });
          owned = typeof start.props.softlink === 'string' && start.props.softlink.startsWith(`${servicesPath}/`);
        } catch {
          // The wrapper is gone or unreadable, so nothing says it was ours.
        }
      }
      if (!owned) continue;

      await cmd.execute(`service stop ${service.name}`); // ignore: may not be running
      await cmd.execute(`service disable ${service.name}`); // ignore: may not be enabled
      const res = await cmd.execute(`service remove ${service.name}`);
      if (res.code !== 0) {
        await fail(`service remove ${service.name}: ${res.stderr}`);
        continue;
      }
      if (target === wrapperDir) await cmd.execute(`rm -rf ${wrapperDir}`);
      if (!cmd.json) await cmd.write(`  Retired service '${service.name}'\n`);
    }
  }

  // 4. Register pipelines
  const pipelinesDir = join(modulePath, 'pipelines');
  const currentPipelineNames = new Set<string>();
  let pipelineDefinitionsValid = true;
  if (await cmd.sys.vfs.exists(cmd.access, pipelinesDir)) {
    const children = await cmd.sys.vfs.children(cmd.access, pipelinesDir);

    for (const child of children) {
      if (!child.name.endsWith('.yaml') && !child.name.endsWith('.yml')) continue;

      const yamlPath = join(pipelinesDir, child.name);
      const res = await cmd.execute(`pipeline define ${yamlPath}`);
      if (res.code !== 0) {
        await fail(`pipeline define ${child.name}: ${res.stderr}`);
        pipelineDefinitionsValid = false;
      } else {
        try {
          const handle = await cmd.sys.vfs.open(cmd.access, yamlPath, { mode: 'r' });
          try {
            currentPipelineNames.add(parsePipeline(await toText(handle.readable)).name);
          } finally {
            await handle.close();
          }
        } catch {
          // pipeline define just parsed this same file, so this can only be a
          // concurrent source change. Do not reconcile from a partial view.
          pipelineDefinitionsValid = false;
        }
        if (!cmd.json) await cmd.write(`  Registered pipeline '${child.name}'\n`);
      }
    }
  }

  // Definitions are symlinks back into the module's pipelines directory. One
  // whose YAML the module does not ship any more is undefined, so a renamed
  // pipeline stops matching events, unless another installed module ships it:
  // then it is defined from that module's YAML, since a pipeline moving between
  // modules can be held by the old owner when it drops it (`pipeline define`
  // points a name at whoever defined it last, and an update sets the modules
  // that depend on the updated one up again). Reconcile only links owned by this
  // module; definitions installed from elsewhere are not ours to touch. If any
  // current definition failed, leave the set as it is rather than turning a
  // broken upgrade into destructive partial removal.
  if (pipelineDefinitionsValid) {
    const definitionsPath = join(cmd.env.PIPELINES_PATH || PIPELINES_PATH, 'definitions');
    if (await cmd.sys.vfs.exists(cmd.access, definitionsPath)) {
      const definitions = await cmd.sys.vfs.children(cmd.access, definitionsPath, { readlink: true });
      for (const definition of definitions) {
        const target = definition.node.props.softlink;
        if (typeof target !== 'string' || !target.startsWith(`${pipelinesDir}/`)) continue;
        if (currentPipelineNames.has(definition.name)) continue;

        const heir = await pipelineShippedElsewhere(cmd, definition.name, modulePath);
        const res = await cmd.execute(heir ? `pipeline define ${shq(heir)}` : `pipeline undefine ${definition.name}`);
        if (res.code !== 0) {
          // What `pipeline define` answers names the heir's YAML.
          const about = heir
            ? { modules: [basename(dirname(dirname(heir)))], kept: `pipeline define ${definition.name}: it could not be handed to a module kept to groups you are not in` }
            : undefined;
          await fail(`pipeline ${heir ? 'define' : 'undefine'} ${definition.name}: ${res.stderr}`, about);
        } else if (!cmd.json) {
          await cmd.write(heir ? `  Handed pipeline '${definition.name}' to ${heir}\n` : `  Retired pipeline '${definition.name}'\n`);
        }
      }
    }
  }

  // 5. Link a site into /var/www. Only a built site: a module's ui/ may also hold the sources of
  // its pages, which are bundled, not served (ein/core#427). A link this module made to
  // a ui/ that is no site is retired, so that sources are never served under the module's
  // host name.
  const uiPath = join(modulePath, 'ui');
  const wwwPath = cmd.env.WWW_PATH || WWW_PATH;
  const siteLink = join(wwwPath, manifest.name);
  if (await cmd.sys.vfs.exists(cmd.access, join(uiPath, 'index.html'))) {
    await cmd.execute(`mkdir -p ${wwwPath}`);

    if (await cmd.sys.vfs.exists(ADMIN_ACCESS, siteLink, { follow: false })) {
      if (!cmd.json) await cmd.write(`  UI already linked at ${siteLink}\n`);
    } else {
      const res = await cmd.execute(`ln -s ${uiPath} ${siteLink}`);
      if (res.code !== 0) {
        await fail(`failed to link UI: ${res.stderr}`);
      } else {
        if (!cmd.json) await cmd.write(`  Linked UI at ${siteLink}\n`);
      }
    }
  } else {
    try {
      const link = await cmd.sys.vfs.get(ADMIN_ACCESS, siteLink, { follow: false });
      if (typeof link.props.softlink === 'string' && link.props.softlink.startsWith(`${modulePath}/`)) {
        await cmd.sys.vfs.unlink(ADMIN_ACCESS, siteLink, wwwPath, { readlink: true });
        if (!cmd.json) await cmd.write(`  Retired UI link at ${siteLink}\n`);
      }
    } catch {
      // Not linked.
    }
  }

  // 6. Link its navigation entries into /etc/ui/nav.d (or its groups' homes), its settings into /etc/config.d and its drop-ins into /etc/<x>.d
  for (const problem of await linkModuleFiles(cmd, manifest.name, modulePath, groups)) await fail(problem);

  // 7. Run its setup.sh, as the administrator: what the module does once more at each setup, as it is
  // installed, updated and at every boot, such as fetching what it needs that is not there yet. It
  // sources /etc/bashrc first, as a new shell does, which this setup has just put the module's bins
  // in, beside those of the modules set up before it, its dependencies. One that fails or runs out
  // of time is said, not a failed setup: the module works, and the next setup runs it again.
  const setupScript = `${modulePath}/setup.sh`;
  if (await cmd.sys.vfs.exists(cmd.access, setupScript)) {
    const bashrc = `${cmd.env.ETC_PATH || ETC_PATH}/bashrc`;
    const ran = await cmd.execute(`source ${shq(bashrc)}; source ${shq(setupScript)}`, { timeoutMs: SETUP_SCRIPT_TIMEOUT_MS });
    if (!cmd.json && ran.stdout.trim()) await cmd.write(`  setup.sh: ${ran.stdout.trim().replaceAll('\n', '\n    ')}\n`);
    if (ran.timedOut) await cmd.writeError(`  setup.sh: gave up after ${SETUP_SCRIPT_TIMEOUT_MS / 60_000} minutes; the next setup runs it again\n`);
    else if (ran.code !== 0) await cmd.writeError(`  setup.sh: exited with ${ran.code}${ran.stderr.trim() ? `: ${ran.stderr.trim()}` : ''}; the next setup runs it again\n`);
  }

  // The `{ ok: true }` JSON belongs to the caller, not here — `--all` sets up many modules and
  // must emit one object, not one per module.
  if (problems.length > 0) {
    await cmd.writeError(`mod setup: module '${manifest.name}' setup incomplete\n`);
    recordModuleSetup(name, problems);
    return 1;
  }

  recordModuleSetup(name, []);

  if (!cmd.json) await cmd.write(`Module '${manifest.name}' setup complete\n`);
  return 0;
};

modSetup.spec = {
  name: 'mod-setup',
  admin: true,
  effect: 'write' as const,
  description: 'Set up a module already in the modules directory',
  args: [
    {
      name: 'name',
      type: 'string' as const,
      description: 'Module name (directory name under /modules), or --all for every module in dependency order',
    },
  ],
};
