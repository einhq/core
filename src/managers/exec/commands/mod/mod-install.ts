/**
 * mod install — fetch modules from their repositories and set them up.
 *
 * A module is named by its repository's address, `https://host/owner/module-x`, or by its name,
 * which the first of `CFG_MODULE_SOURCES` to have `module-<name>` answers; either may end in
 * `@<branch, tag or commit>`, and without one the newest release is taken — the highest `v<version>`
 * tag, or when its `mod.json` asks for a module API this core does not provide, the highest whose
 * does — or the default branch when there is none; a commit's id may be cut short, and is recorded
 * whole. The tree at that commit is unpacked beside the installed
 * modules (`MOD_INSTALL_PATH`), checked, renamed into place and linked into `MOD_PATH`, the way
 * boot links them.
 *
 * Before anything is replaced: the module must be no deployment's (a name the deployment mounts
 * runs from there), it must be written for this core's module API, and its exports and pages must
 * hold. A dependency that is not installed is installed first, from the module's own organisation
 * and else from the sources, at its newest release in the range the module asks for; one installed
 * at a version the module does not accept refuses it.
 * An update must be accepted by every installed module that depends on it, unless `--force`.
 *
 * The modules named are one change: before any is put in place, the `mod.json` each would be
 * installed at is read, and the ranges are judged by where the change ends. A module named
 * beside one it depends on is judged by its new range, not the one installed, and a dependency
 * named is put in place before the module that needs it, so a release that breaks its dependents
 * goes in with theirs that accept it (`mod install archive importer`).
 *
 * Then each module put in place is set up, dependencies first, and its services started — or
 * restarted, on an update — and every module depending on one put in place, however indirectly, is
 * set up again with its running services restarted, so nothing keeps running the code replaced, and
 * one that lacked the module works.
 * A service that reads the modules' drop-ins (a module's `dropIns`) and runs is restarted last
 * when a module put in place adds or changes some it reads, once every one is linked.
 *
 * A module installed at a release this core cannot run — written for another module API, as after
 * an update of core that changed it — counts as missing: as a dependency it is replaced by the
 * newest release in the range asked for, and the modules depending on it need not accept the one
 * that replaces it.
 *
 * Boot installs the modules the deployment asks for (`INSTALL_MODULES`), and the repositories of
 * those installed, with `--missing`, which leaves an installed module this core runs as it is
 * without asking a forge and replaces one it cannot run with the newest release it can; and with
 * `--no-setup`, which leaves the setting up to boot's own `mod setup --all` and the starting of
 * services to its last step.
 *
 * The work is the installer's (`src/modules/installer.ts`): one install at a time, in a shell of its
 * own, so it goes on when the session that asked for it ends. `mod install` starts it and follows
 * it to its end, saying what it says; interrupted, it stops following and the install goes on.
 * With `--background` it only starts it. Asked for what is running already, it follows that; asked
 * for anything else while an install runs, it refuses. `mod status` says how far an install has got.
 */

import { basename, join } from '@std/path';
import { tryParse, tryParseRange } from '@std/semver';
import { inRange } from '../../../../modules/version.ts';
import { ulid } from '@std/ulid';
import type { InstalledModule, ModuleInstall, ModuleInstallResult, ModuleInstallStatus } from '../../../../lib/api/mod.ts';
import { ADMIN_ACCESS } from '../../../../lib/access/mod.ts';
import { groupGid } from '../../../../lib/auth/member-gids.ts';
import { writeModuleGroups } from '../../../../modules/audience.ts';
import { parseArgs } from '../../../../lib/args/mod.ts';
import { DEV_MODULES_PATH, MOD_INSTALL_PATH, MOD_PATH } from '../../../../lib/paths.ts';
import {
  ABBREVIATED_COMMIT,
  fetchArchive,
  fetchCommit,
  fetchFile,
  fetchRefs,
  findRelease,
  ForgeError,
  type InstallTarget,
  MODULE_NAME,
  MODULE_REPOSITORY_PREFIX,
  moduleNameOf,
  type ModuleSource,
  parseInstallTarget,
  type Refs,
  releases,
  type Repository,
  repositoryOf,
  resolveRef,
  type Tokens,
} from '../../../../modules/forge.ts';
import { changedBeyondPages, readInstallRecord, REPLACED_PREFIX, STAGING_PREFIX, unpackArchive, writeInstallRecord } from '../../../../modules/install.ts';
import { moduleSetupOf } from '../../../../modules/setup-state.ts';
import { INSTALL_JOB_VAR, installerOf, type InstallJob } from '../../../../modules/installer.ts';
import { checkCoreApi, checkExports, checkUi, MODULE_API_VERSION, type ModuleManifest, readManifests, readModJson, resolveSetupOrder } from '../../../../modules/mod.ts';
import { NODE_TYPE_DIRECTORY } from '../../../../vfs/types/directory.ts';
import { NODE_TYPE_SOFTLINK } from '../../../../vfs/types/softlink.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';
import { groupHomeProblem } from '../auth/group-home.ts';
import { accountNames } from '../system/accounts.ts';
import { setupOne } from './mod-setup.ts';
import { followInstall } from './mod-status.ts';
import { changedDropIns, dropInReaders } from './module-links.ts';
import { restartServices, runningServices, servicesOf } from './module-services.ts';
import { rebuildModulePages } from './module-pages.ts';
import { ARCHIVE_TIMEOUT_MS, FORGE_TIMEOUT_MS, moduleSources, within } from './sources.ts';

/** Why one module cannot be installed, said as it is. */
class InstallError extends Error {}

type Run = {
  cmd: Command;
  /** The install this run does the work of, told how far it has got. */
  job: InstallJob;
  sources: ModuleSource[];
  tokens: Tokens;
  /** `CFG_MODULE_PRERELEASES`: whether a prerelease is taken like a release. */
  prereleases: boolean;
  /** `MOD_INSTALL_PATH`: where installed modules live. */
  store: string;
  /** `MOD_PATH`: where every module is linked. */
  modules: string;
  /** `DEV_MODULES_PATH`: the deployment's modules. */
  deployment: string;
  force: boolean;
  /** Only what is not installed: a module installed, at any version, is left as it is. */
  missing: boolean;
  /** What this run put in place, dependencies first. */
  installed: InstalledModule[];
  /** The modules being installed, for a dependency that leads back to one of them. */
  visiting: Set<string>;
  /** The updated modules whose new tree differs from the old only in its pages (`changedBeyondPages`). */
  pagesOnly: Set<string>;
  /** The drop-in directories the modules put in place add, change or take away (`changedDropIns`). */
  dropIns: Set<string>;
  /** The modules named, by name, with what each would be installed at (`planTarget`). */
  planned: Map<string, Planned>;
  /** The modules named that this run has tried already, put in place or not. */
  settled: Set<string>;
  /** Says why one module could not be installed, and the run goes on. */
  fail: (message: string) => Promise<void>;
};

/** A module named, with the version and dependencies of the `mod.json` it would be installed at. */
type Planned = { target: InstallTarget; version?: string; dependencies: Record<string, string> };

const short = (commit: string): string => commit.slice(0, 9);

/** How often an install says how many files of a module it has unpacked. */
const PROGRESS_EVERY_MS = 10_000;

const say = async (run: Run, line: string): Promise<void> => {
  if (!run.cmd.json) await run.cmd.write(`${line}\n`);
};

/** Whether this core provides the module API `manifest` asks for. */
const runs = (manifest: ModuleManifest): boolean => checkCoreApi(manifest).errors.length === 0;

/**
 * Whether `version` is in `range`, a prerelease counting as the release it leads to; a version or
 * range that does not parse is not held against it.
 */
const accepts = (version: string | undefined, range: string): boolean => {
  const [parsed, parsedRange] = [tryParse(version ?? ''), tryParseRange(range)];
  return parsed === undefined || parsedRange === undefined || inRange(parsed, parsedRange);
};

/** Make `path` and the directories above it. */
const ensurePath = async (cmd: Command, path: string): Promise<void> => {
  let parent = '/';
  for (const segment of path.split('/').filter(Boolean)) {
    await cmd.sys.vfs.ensure(cmd.access, NODE_TYPE_DIRECTORY, parent, segment, { props: { mode: 0o755 } });
    parent = join(parent, segment);
  }
};

/** A published module's repository and refs: the first source with `module-<name>`. */
const findPublished = async (run: Run, name: string): Promise<{ repository: Repository; refs: Refs }> => {
  if (run.sources.length === 0) throw new InstallError(`no module sources to find '${name}' in: CFG_MODULE_SOURCES is empty; name its repository instead`);
  const reasons: string[] = [];
  for (const source of run.sources) {
    const repository = repositoryOf(source, `${MODULE_REPOSITORY_PREFIX}${name}`);
    try {
      return { repository, refs: await fetchRefs(repository, run.tokens, within(run.cmd, FORGE_TIMEOUT_MS)) };
    } catch (error) {
      if (!(error instanceof ForgeError)) throw error;
      reasons.push(error.message);
    }
  }
  throw new InstallError(`no module source has '${name}': ${reasons.join('; ')}`);
};

/** Where `target` is, and its refs. A dependency, named, is looked for beside the module needing it first. */
const locate = async (run: Run, target: InstallTarget, near?: Repository): Promise<{ repository: Repository; refs: Refs }> => {
  if (target.kind === 'repository') {
    try {
      return { repository: target.repository, refs: await fetchRefs(target.repository, run.tokens, within(run.cmd, FORGE_TIMEOUT_MS)) };
    } catch (error) {
      if (error instanceof ForgeError) throw new InstallError(error.message);
      throw error;
    }
  }
  if (near) {
    const repository = repositoryOf(near, `${MODULE_REPOSITORY_PREFIX}${target.name}`);
    try {
      return { repository, refs: await fetchRefs(repository, run.tokens, within(run.cmd, FORGE_TIMEOUT_MS)) };
    } catch (error) {
      if (!(error instanceof ForgeError)) throw error;
    }
  }
  return await findPublished(run, target.name);
};

/** The commit a short id names, recorded as its whole id, as a whole id given is; nothing when it names none. */
const resolveAbbreviated = async (run: Run, repository: Repository, ref?: string): Promise<{ ref: string; commit: string } | undefined> => {
  if (!ref || !ABBREVIATED_COMMIT.test(ref)) return undefined;
  try {
    const commit = await fetchCommit(repository, ref, run.tokens, within(run.cmd, FORGE_TIMEOUT_MS));
    return commit ? { ref: commit, commit } : undefined;
  } catch (error) {
    if (error instanceof ForgeError) throw new InstallError(error.message);
    throw error;
  }
};

/**
 * The newest release older than the one `taken` names, in `range` when there is one, whose
 * `mod.json` asks for a module API this core provides; nothing when none does.
 */
const olderCompatible = async (run: Run, repository: Repository, refs: Refs, taken: string, range?: string): Promise<string | undefined> => {
  const all = releases(refs, run.prereleases);
  const at = all.findIndex((release) => release.tag === taken);
  const candidates = at < 0 ? [] : all.slice(at + 1).filter((release) => range === undefined || accepts(release.version, range));
  try {
    const found = await findRelease<ModuleManifest>(
      repository,
      candidates,
      run.tokens,
      runs,
      within(run.cmd, FORGE_TIMEOUT_MS),
    );
    return found?.release.tag;
  } catch (error) {
    if (error instanceof ForgeError) throw new InstallError(error.message);
    throw error;
  }
};

/** Whether `MOD_PATH/<name>` is the link to the installed module of that name. */
const linksTo = async (run: Run, name: string): Promise<boolean> => {
  try {
    return (await run.cmd.sys.vfs.get(ADMIN_ACCESS, join(run.modules, name), { follow: false })).props.softlink === join(run.store, name);
  } catch {
    return false;
  }
};

/** Refuses a name the deployment provides: its module runs, whatever is installed. */
const refuseDeployed = async (run: Run, name: string): Promise<void> => {
  const deployed = join(run.deployment, name);
  if (await run.cmd.sys.vfs.exists(run.cmd.access, join(deployed, 'mod.json'))) {
    throw new InstallError(`'${name}' is one of the deployment's modules (${deployed}), which runs instead`);
  }
};

/**
 * The installed modules that depend on `name`, with the range each accepts. One this core cannot
 * run is left out: it is replaced before it runs again, and what replaces it asks anew.
 */
const dependentsOf = async (run: Run, name: string): Promise<[string, string][]> =>
  [...(await readManifests(run.cmd.sys.vfs, run.cmd.access, run.modules)).values()]
    .filter((manifest) => manifest.name !== name && manifest.dependencies?.[name] !== undefined && runs(manifest))
    .map((manifest) => [manifest.name, manifest.dependencies![name]]);

/**
 * What a module named would be installed at, as `installTarget` would take it: its name, and the
 * version and dependencies of that commit's `mod.json`. Nothing when that cannot be told without
 * installing it, which then says why.
 */
const planTarget = async (run: Run, target: InstallTarget): Promise<[string, Planned] | undefined> => {
  try {
    const located = await locate(run, target);
    const read = async (ref?: string) => {
      const resolved = resolveRef(located.refs, ref, undefined, run.prereleases) ?? await resolveAbbreviated(run, located.repository, ref);
      if (!resolved) return undefined;
      const text = await fetchFile(located.repository, resolved.commit, 'mod.json', run.tokens, within(run.cmd, FORGE_TIMEOUT_MS));
      return text === undefined ? undefined : { resolved, manifest: JSON.parse(text) as ModuleManifest };
    };
    let found = await read(target.ref);
    // A newest release for another module API gives way to the newest this core runs, as it does when installed.
    if (found && target.ref === undefined && !runs(found.manifest)) {
      const older = await olderCompatible(run, located.repository, located.refs, found.resolved.ref);
      found = older ? await read(older) : undefined;
    }
    const name = found?.manifest.name;
    if (!found || typeof name !== 'string' || !MODULE_NAME.test(name)) return undefined;
    return [name, { target, version: found.manifest.version, dependencies: found.manifest.dependencies ?? {} }];
  } catch {
    return undefined;
  }
};

/**
 * Put a module named in place, once: before the module that needs it, or where it was named.
 * Why it could not be is said with `run.fail`, and the run goes on.
 */
const installPlanned = async (run: Run, name: string): Promise<InstalledModule | undefined> => {
  const planned = run.planned.get(name);
  if (!planned || run.settled.has(name)) return undefined;
  run.settled.add(name);
  try {
    return await installTarget(run, planned.target);
  } catch (error) {
    if (!(error instanceof InstallError)) throw error;
    await run.fail(error.message);
    return undefined;
  }
};

/**
 * Put one module in place, its missing dependencies first; nothing when the commit asked for is
 * the one installed already. Without a ref, `range` picks the newest release in it, and a release
 * written for another module API gives way to the newest older one written for this core's.
 * `located` is the repository and its refs when they are known already. Throws an `InstallError`
 * saying why it cannot be installed.
 */
const installTarget = async (
  run: Run,
  target: InstallTarget,
  near?: Repository,
  range?: string,
  located?: { repository: Repository; refs: Refs },
): Promise<InstalledModule | undefined> => {
  const { cmd } = run;
  const vfs = cmd.sys.vfs;
  // The module it is named for, which the repository's mod.json confirms once it is fetched.
  const expected = target.kind === 'name' ? target.name : moduleNameOf(target.repository);
  const installed = await readModJson(vfs, cmd.access, join(run.modules, expected));
  if (run.missing && installed && runs(installed)) {
    await say(run, `${expected} is installed; left as it is`);
    return undefined;
  }
  await refuseDeployed(run, expected);
  if (installed && !runs(installed)) {
    await say(
      run,
      `${[expected, installed.version].filter(Boolean).join(' ')} is installed and needs core API ${installed.coreApi}, and this core provides ${MODULE_API_VERSION}`,
    );
  }
  const { repository, refs } = located ?? await locate(run, target, near);
  const resolved = resolveRef(refs, target.ref, range, run.prereleases) ?? await resolveAbbreviated(run, repository, target.ref);
  if (!resolved) {
    throw new InstallError(
      target.ref ? `${repository.repository} has no branch, tag or commit '${target.ref}'` : `${repository.repository} has no release and no default branch`,
    );
  }

  const current = await readInstallRecord(vfs, cmd.access, join(run.store, expected));
  // One this core cannot run is fetched again all the same, for a release it can run instead.
  const same = current?.repository === repository.repository && current.commit === resolved.commit && (!installed || runs(installed));
  if (!run.force && same && await linksTo(run, expected)) {
    await say(run, `${expected} is installed at ${short(resolved.commit)} (${resolved.ref}) already`);
    return undefined;
  }

  await say(run, `Fetching ${repository.repository} at ${resolved.ref} (${short(resolved.commit)})...`);
  await ensurePath(cmd, run.store);
  const staging = join(run.store, `${STAGING_PREFIX}${ulid().toLowerCase()}`);
  await vfs.create(cmd.access, NODE_TYPE_DIRECTORY, run.store, basename(staging), { props: { mode: 0o755 } });
  let staged = true;
  try {
    let unpacked;
    let said = Date.now();
    const unpacking = async (files: number) => {
      run.job.progress({ module: expected, files });
      if (Date.now() - said < PROGRESS_EVERY_MS) return;
      said = Date.now();
      await say(run, `  ${files} files of ${expected} unpacked`);
    };
    try {
      unpacked = await unpackArchive(
        vfs,
        cmd.access,
        await fetchArchive(repository, resolved.commit, run.tokens, within(cmd, ARCHIVE_TIMEOUT_MS)),
        staging,
        unpacking,
      );
    } catch (error) {
      if (error instanceof ForgeError) throw new InstallError(error.message);
      throw new InstallError(`${repository.repository} at ${short(resolved.commit)}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      run.job.progress();
    }
    await say(run, `  ${unpacked.files} files of ${expected} unpacked`);
    for (const skipped of unpacked.skipped) await cmd.writeError(`mod install: ${skipped}\n`);

    const manifest = await readModJson(vfs, cmd.access, staging);
    if (!manifest) throw new InstallError(`${repository.repository} at ${short(resolved.commit)} has no mod.json at its top: not a module`);
    const name = manifest.name;
    if (typeof name !== 'string' || !MODULE_NAME.test(name)) {
      throw new InstallError(`${repository.repository}: its mod.json names no module, or one no directory can be named: ${name}`);
    }
    if (target.kind === 'name' && name !== target.name) throw new InstallError(`${repository.repository} holds the module '${name}', not '${target.name}'`);
    if (run.visiting.has(name)) throw new InstallError(`'${name}' depends on itself, through ${[...run.visiting].join(' -> ')}`);

    await refuseDeployed(run, name);

    const installedPath = join(run.store, name);
    const linkPath = join(run.modules, name);
    // A link to a module that is gone is replaced; anything else there is not this command's.
    const linked = await linksTo(run, name);
    if (!linked && await vfs.exists(cmd.access, linkPath)) {
      throw new InstallError(`${linkPath} is a module mod install did not put there; mod remove ${name} first`);
    }

    const problems = [
      ...checkCoreApi(manifest).errors,
      ...(await checkExports(vfs, cmd.access, staging, manifest)).errors,
      ...checkUi(manifest).errors,
    ];
    if (problems.length > 0) {
      const older = target.ref === undefined && checkCoreApi(manifest).errors.length > 0 ? await olderCompatible(run, repository, refs, resolved.ref, range) : undefined;
      if (older === undefined) throw new InstallError(problems.join('; '));
      await say(
        run,
        `${[name, manifest.version].filter(Boolean).join(' ')} needs core API ${manifest.coreApi}, and this core provides ${MODULE_API_VERSION}: taking ${older}`,
      );
      return await installTarget(run, { ...target, ref: older }, near, range, { repository, refs });
    }

    run.visiting.add(name);
    try {
      for (const [dependency, range] of Object.entries(manifest.dependencies ?? {})) {
        if (!run.visiting.has(dependency)) await installPlanned(run, dependency);
        const present = await readModJson(vfs, cmd.access, join(run.modules, dependency));
        let version = present && runs(present) ? present.version : undefined;
        if (version === undefined) {
          await say(run, `${name} needs ${dependency} ${range}${present ? '' : ', which is not installed'}`);
          version = (await installTarget(run, { kind: 'name', name: dependency }, repository, range))?.version ?? undefined;
          version ??= (await readModJson(vfs, cmd.access, join(run.store, dependency)))?.version;
        }
        if (!accepts(version, range)) {
          throw new InstallError(
            `${name} needs ${dependency} ${range}, and ${dependency} ${version} is installed: mod install ${dependency} ${name} updates both, when a release of ${dependency} in that range runs on this core`,
          );
        }
      }
    } finally {
      run.visiting.delete(name);
    }

    if (!run.force) {
      // A dependent named too and not yet put in place, or being put in place now, is judged by the range it is installed with.
      const refusing = (await dependentsOf(run, name))
        .map(([dependent, range]): [string, string | undefined] => {
          const planned = run.settled.has(dependent) && !run.visiting.has(dependent) ? undefined : run.planned.get(dependent);
          return [dependent, planned ? planned.dependencies[name] : range];
        })
        .filter((entry): entry is [string, string] => entry[1] !== undefined && !accepts(manifest.version, entry[1]));
      if (refusing.length > 0) {
        const needs = refusing.map(([dependent, range]) => `${dependent} needs ${name} ${range}`).join(', ');
        const together = [name, ...refusing.map(([dependent]) => dependent)].join(' ');
        throw new InstallError(
          `${needs}, and this is ${name} ${manifest.version}: mod install ${together} updates them together, when ${
            refusing.length > 1 ? 'they have releases' : 'it has a release'
          } that accept it (mod outdated says), and --force installs it all the same`,
        );
      }
    }

    const record: ModuleInstall = { repository: repository.repository, ref: resolved.ref, commit: resolved.commit, at: new Date().toISOString() };
    await writeInstallRecord(vfs, cmd.access, staging, record);

    // The new tree takes the name before the old one is removed, so the name always holds a whole module.
    const updated = await vfs.exists(cmd.access, installedPath, { follow: false });
    // Only a module with services has anything a comparison could spare, and a module of map tiles
    // has tens of thousands of files to compare.
    const hasServices = updated && (await vfs.exists(cmd.access, join(installedPath, 'services')) || await vfs.exists(cmd.access, join(staging, 'services')));
    // One that did not work has no services running to spare.
    const working = linked && moduleSetupOf(name)?.ok !== false;
    if (hasServices && working && !await changedBeyondPages(vfs, cmd.access, installedPath, staging)) run.pagesOnly.add(name);
    for (const dir of await changedDropIns(cmd, updated ? installedPath : undefined, staging)) run.dropIns.add(dir);
    const replaced = `${REPLACED_PREFIX}${name}-${ulid().toLowerCase()}`;
    if (updated) await vfs.rename(cmd.access, run.store, name, run.store, replaced, { failIfExists: true });
    await vfs.rename(cmd.access, run.store, basename(staging), run.store, name, { failIfExists: true });
    staged = false;
    if (updated) await vfs.unlink(ADMIN_ACCESS, join(run.store, replaced), run.store, { recursive: true });

    // Looked at again: the module may have been removed while its dependencies were fetched.
    if (!await linksTo(run, name)) {
      await ensurePath(cmd, run.modules);
      if (await vfs.exists(ADMIN_ACCESS, linkPath, { follow: false })) await vfs.unlink(ADMIN_ACCESS, linkPath, run.modules, { readlink: true });
      await vfs.create(ADMIN_ACCESS, NODE_TYPE_SOFTLINK, run.modules, name, { props: { softlink: installedPath } });
    }

    const installed: InstalledModule = { ...record, name, version: manifest.version ?? null, updated };
    run.installed.push(installed);
    await say(run, `${updated ? 'Updated' : 'Installed'} ${[name, manifest.version].filter(Boolean).join(' ')} from ${repository.repository} at ${short(resolved.commit)}`);
    return installed;
  } finally {
    if (staged) {
      try {
        await vfs.unlink(ADMIN_ACCESS, staging, run.store, { recursive: true });
      } catch {
        // Nothing reads a staging directory, and the next install's name is another.
      }
    }
  }
};

/**
 * Every installed module that depends on one of `changed`, directly or through another, in setup
 * order, leaving out `changed` and `skip`.
 */
const affectedBy = async (cmd: Command, changed: Set<string>, skip: Set<string>): Promise<string[]> => {
  const manifests = await readManifests(cmd.sys.vfs, cmd.access, cmd.env.MOD_PATH || MOD_PATH);
  const reached = new Set(changed);
  const { order } = resolveSetupOrder(manifests);
  for (const name of order) {
    if (Object.keys(manifests.get(name)?.dependencies ?? {}).some((dependency) => reached.has(dependency))) reached.add(name);
  }
  return order.filter((name) => reached.has(name) && !changed.has(name) && !skip.has(name));
};

/** Remove the trees an install EiN stopped in the middle of left beside the installed modules. */
const removeLeftovers = async (run: Run): Promise<void> => {
  let children;
  try {
    children = await run.cmd.sys.vfs.children(ADMIN_ACCESS, run.store);
  } catch {
    return;
  }
  for (const child of children) {
    if (!child.name.startsWith(STAGING_PREFIX) && !child.name.startsWith(REPLACED_PREFIX)) continue;
    await run.cmd.sys.vfs.unlink(ADMIN_ACCESS, join(run.store, child.name), run.store, { recursive: true });
    await say(run, `Removed ${child.name}, left by an install that did not finish`);
  }
};

const parseFlags = (cmd: Command) => parseArgs(cmd.args, { boolean: ['force', 'missing', 'no-setup', 'background'], string: ['groups'], alias: { f: 'force' } });

export const modInstall = async (cmd: Command): CmdReturn => {
  const flags = parseFlags(cmd);
  if (flags._.length === 0) {
    await cmd.writeError('mod install: name a module or its repository\n');
    await cmd.writeError(
      'usage: mod install <name | https://host/owner/module-name>[@ref]... [--groups a,b] [--force] [--missing] [--no-setup] [--background]\n',
    );
    return 1;
  }

  const installer = installerOf(cmd.sys);
  const jobId = cmd.env[INSTALL_JOB_VAR];
  if (jobId) {
    const job = installer.running;
    if (job?.id !== jobId) {
      await cmd.writeError(`mod install: no install ${jobId} is running\n`);
      return 1;
    }
    return await installNow(cmd, job);
  }

  const args = cmd.args.filter((arg) => arg !== '--background');
  let job = installer.running;
  if (job && job.args.join('\0') !== args.join('\0')) {
    await cmd.writeError(
      `mod install: mod install ${job.args.join(' ')} is running, since ${job.startedAt.toISOString()}, for ${job.by}; mod status --follow follows it\n`,
    );
    return 1;
  }
  if (job) {
    if (!cmd.json && !flags.background) await cmd.write('The same install is running already; following it\n');
  } else {
    job = installer.start(args, (await accountNames(cmd))(cmd.access.uid), cmd.env);
  }
  if (flags.background) {
    if (cmd.json) await cmd.writeJSON({ install: job.toJSON() } satisfies ModuleInstallStatus);
    else await cmd.write('Installing in the background; mod status says how far it has got\n');
    return 0;
  }
  const code = await followInstall(cmd, job);
  if (cmd.json && job.result) await cmd.writeJSON(job.result satisfies ModuleInstallResult);
  return code;
};

/** The install itself, run in the installer's shell for `job`. */
const installNow = async (cmd: Command, job: InstallJob): CmdReturn => {
  const flags = parseFlags(cmd);
  const targets = flags._.map(String);
  const groups = typeof flags.groups === 'string' ? flags.groups.split(',').map((group) => group.trim()).filter(Boolean) : [];
  for (const group of groups) {
    const gid = await groupGid(cmd.sys.vfs, group);
    if (gid === undefined) {
      await cmd.writeError(`mod install: no group ${group}\n`);
      return 1;
    }
    const problem = await groupHomeProblem(cmd, group, gid);
    if (problem) {
      await cmd.writeError(`mod install: a module is kept to groups that can have a home, for its navigation, and ${problem}\n`);
      return 1;
    }
  }

  const { sources, problems, insecure, tokens, prereleases } = await moduleSources(cmd);
  for (const problem of problems) await cmd.writeError(`mod install: CFG_MODULE_SOURCES: ${problem}\n`);

  const failed: string[] = [];
  const run: Run = {
    cmd,
    job,
    sources,
    tokens,
    prereleases,
    store: cmd.env.MOD_INSTALL_PATH || MOD_INSTALL_PATH,
    modules: cmd.env.MOD_PATH || MOD_PATH,
    deployment: cmd.env.DEV_MODULES_PATH || DEV_MODULES_PATH,
    force: flags.force === true,
    missing: flags.missing === true,
    installed: [],
    visiting: new Set(),
    pagesOnly: new Set(),
    dropIns: new Set(),
    planned: new Map(),
    settled: new Set(),
    fail: async (message) => {
      failed.push(message);
      await cmd.writeError(`mod install: ${message}\n`);
    },
  };
  await removeLeftovers(run);

  const parsed: InstallTarget[] = [];
  for (const value of targets) {
    const target = parseInstallTarget(value, insecure);
    if ('error' in target) await run.fail(target.error);
    else parsed.push(target);
  }
  // Several named are one change, judged where it ends; one alone, or --missing, needs no plan.
  const named = new Map<InstallTarget, string>();
  if (parsed.length > 1 && !run.missing) {
    for (const [target, plan] of parsed.map((target) => [target, planTarget(run, target)] as const)) {
      const found = await plan;
      if (!found || run.planned.has(found[0])) continue;
      run.planned.set(...found);
      named.set(target, found[0]);
    }
  }

  const put = new Set<string>();
  for (const target of parsed) {
    const name = named.get(target);
    if (name !== undefined) {
      await installPlanned(run, name);
      continue;
    }
    try {
      const installed = await installTarget(run, target);
      if (installed) put.add(installed.name);
    } catch (error) {
      if (!(error instanceof InstallError)) throw error;
      await run.fail(error.message);
    }
  }
  // Kept to their groups before they are set up, so none is everyone's on the way; a module named
  // may have been put in place earlier, as another's dependency.
  for (const module of groups.length > 0 ? run.installed : []) {
    if (put.has(module.name) || run.planned.has(module.name)) await writeModuleGroups(cmd.sys.vfs, module.name, groups);
  }

  // What was put in place runs: set up, dependencies first, with its services started. An update
  // of its pages alone leaves its services running: a restart hangs up every step they have in
  // flight, minutes of a video's model work among them (ein/core#862).
  const setUp = flags['no-setup'] === true ? [] : run.installed;
  // A service that reads the modules' drop-ins (`dropIns`) reads them as it starts, so one that reads
  // those the run changed starts again once every module is set up and its drop-ins are linked.
  const readers = new Set(setUp.length > 0 ? await dropInReaders(cmd, run.dropIns) : []);
  const startedHere = new Set<string>();
  for (const module of setUp) {
    if (await setupOne(cmd, module.name) !== 0) {
      await run.fail(`${module.name}: its setup failed (mod list --long says why)`);
      continue;
    }
    if (run.pagesOnly.has(module.name)) await say(run, `  Nothing but the pages of ${module.name} changed: its services keep running`);
    else {
      const services = await servicesOf(cmd, module.name);
      for (const service of services) startedHere.add(service);
      await restartServices(cmd, services.filter((service) => !readers.has(service)), 'mod install');
    }
  }

  // What depends on a module put in place set up again, and its running services restarted: one that
  // was there without it, as when the module had been removed or its folder was away, did not work
  // for want of it. Nothing that works depends on another module's pages.
  if (setUp.length > 0) {
    const worked = (name: string): boolean => moduleSetupOf(name)?.ok !== false;
    const inPlace = new Set(run.installed.map((module) => module.name));
    const changed = new Set(setUp.filter((module) => !run.pagesOnly.has(module.name)).map((module) => module.name));
    const byChange = new Set(await affectedBy(cmd, changed, inPlace));
    const affected = (await affectedBy(cmd, new Set(setUp.map((module) => module.name)), inPlace)).filter((name) => byChange.has(name) || !worked(name));
    const running = affected.length > 0 ? await runningServices(cmd) : new Set<string>();
    for (const name of affected) {
      await say(run, `${name} depends on what was installed: setting it up again`);
      const before = worked(name);
      const works = await setupOne(cmd, name) === 0;
      // One that did not work before and still does not, for want of another module say, is no failure of this install.
      if (!works && before) await run.fail(`${name}: its setup failed after the install (mod list --long says why)`);
      else if (!works) await say(run, `  ${name} still does not work (mod list --long says why)`);
      // The services of one that works again may have given up for want of the module.
      const services = (await servicesOf(cmd, name)).filter((service) => running.has(service) || (works && !before));
      for (const service of services) startedHere.add(service);
      await restartServices(cmd, services.filter((service) => !readers.has(service)), 'mod install');
    }
  }

  if (readers.size > 0) {
    const running = await runningServices(cmd);
    const restarting = [...readers].filter((service) => running.has(service) || startedHere.has(service));
    if (restarting.length > 0) await say(run, `The drop-ins in /etc/${[...run.dropIns].join(', /etc/')} changed: restarting what reads them`);
    await restartServices(cmd, restarting, 'mod install');
  }

  if (setUp.length > 0) await rebuildModulePages(cmd);

  job.result = { ok: failed.length === 0, installed: run.installed, failed };
  return failed.length === 0 ? 0 : 1;
};

modInstall.spec = {
  name: 'mod-install',
  admin: true,
  effect: 'write' as const,
  description:
    'Install modules from their repositories, or update them, with the dependencies they lack, and set them up: one install at a time, which goes on when the session ends',
  args: [
    {
      name: 'module',
      type: 'string' as const,
      variadic: true,
      description:
        'A published module by name (archive), or its repository (https://github.com/einhq/module-archive), either with @branch, @tag or @commit (its id whole, or its first seven characters or more); without one, its newest release (v<version> tag) that this core can run, or its default branch when it has none. Several are one change: the ranges between them are judged as they will be once all are installed',
    },
  ],
  flags: [
    {
      name: 'force',
      type: 'bool' as const,
      description: 'Fetch again what is installed at the same commit, and update even when an installed module does not accept the new version',
    },
    {
      name: 'missing',
      type: 'bool' as const,
      description: 'Install only modules not installed, or installed at a release this core cannot run, leaving any other installed one as it is without asking its forge',
    },
    {
      name: 'groups',
      type: 'string' as const,
      description: "Keep the modules named to these groups, comma-separated, as mod groups does; the dependencies it installs with them are everyone's",
    },
    {
      name: 'no-setup',
      type: 'bool' as const,
      description: 'Put the modules in place without setting them up or starting their services, as boot does before its own mod setup --all',
    },
    { name: 'background', type: 'bool' as const, description: 'Start the install and return at once; mod status says how far it has got' },
  ],
};
