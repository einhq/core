/**
 * mod outdated — the installed modules `mod install` fetched, each beside what updating it would
 * take: for one installed at a release, the newest release this core can run, as `mod install`
 * takes it without a ref; for one installed at a branch or another tag, that ref's commit now. One
 * installed at a commit stays there and is left out, as are the deployment's modules.
 *
 * A module is behind when that is another commit and, from a release, a higher version, so one
 * installed from its branch past the newest release is not behind it. One behind says which others
 * have to be updated with it for the ranges between them to hold, and what holds it when one has
 * nothing newer that does (`updatesTogether`). Every repository is asked at once, and one that does
 * not answer is named rather than failing the others. Names narrow the list to those modules; the
 * others are asked all the same, for what goes with them. So is a module kept to groups the caller is
 * not in, which is never named: what it holds is said without saying which module does.
 *
 * What this core cannot run is said too: an installed module that asks for a module API it does not
 * provide, a newest release passed over for that, and a newer build that is only a prerelease where
 * those are not taken. And core itself: its newest release (or `--core <ref>`) when it is newer than
 * what runs, with each installed module its module API leaves out (`readCoreOutdated`).
 */

import { join } from '@std/path';
import { greaterThan, tryParse } from '@std/semver';
import type { CoreOutdated, ModuleBuild, ModuleInstall, ModuleOutdated, OutdatedModule } from '../../../../lib/api/mod.ts';
import { parseArgs } from '../../../../lib/args/mod.ts';
import { MOD_PATH } from '../../../../lib/paths.ts';
import {
  fetchFile,
  fetchRefs,
  findRelease,
  type InsecureHosts,
  parseRepository,
  type Refs,
  refusedHttp,
  releases,
  resolveRef,
  type Tokens,
} from '../../../../modules/forge.ts';
import { readInstallRecord } from '../../../../modules/install.ts';
import { coreFit, MODULE_API_VERSION, type ModuleManifest, readManifests } from '../../../../modules/mod.ts';
import { mayUseModule } from '../../../../modules/audience.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';
import { readCoreOutdated } from './core-outdated.ts';
import { FORGE_TIMEOUT_MS, moduleSources, within } from './sources.ts';
import { type Manifested, updatesTogether } from '../../../../modules/update-plan.ts';

const short = (commit: string): string => commit.slice(0, 9);

/** A release's tag, `v<version>` or a prerelease's, as `mod install` records a module installed without a ref. */
const isRelease = (ref: string): boolean => ref.startsWith('v') && tryParse(ref.slice(1)) !== undefined;

const versionOf = (manifest: Partial<ModuleManifest> | undefined): string | undefined => typeof manifest?.version === 'string' ? manifest.version : undefined;

const readManifest = async (cmd: Command, repository: NonNullable<ReturnType<typeof parseRepository>>, ref: string, tokens: Tokens) => {
  const text = await fetchFile(repository, ref, 'mod.json', tokens, within(cmd, FORGE_TIMEOUT_MS));
  try {
    return text === undefined ? undefined : JSON.parse(text) as Partial<ModuleManifest>;
  } catch {
    return undefined;
  }
};

/** Whether this core provides the module API a manifest asks for; one that names none is taken to run. */
const runsHere = (manifest: Partial<ModuleManifest>): boolean => (coreFit(manifest.coreApi) ?? 'fits') === 'fits';

/** A build as its `mod.json` describes it, and how this core stands to it. */
const buildOf = (ref: string, manifest: Partial<ModuleManifest> | undefined, version = versionOf(manifest)): ModuleBuild => {
  const core = coreFit(manifest?.coreApi);
  return { ref, ...(version ? { version } : {}), ...(core ? { coreApi: manifest!.coreApi, core } : {}) };
};

/** The newest prerelease above every release and `version`, the installed one; nothing when there is none. */
const newerPrerelease = (refs: Refs, version: string | null) => {
  const [newest] = releases(refs, true);
  const parsed = tryParse(newest?.version ?? '');
  const installed = tryParse(version ?? '');
  // The newest of all is a release when no prerelease is above it.
  return parsed?.prerelease?.length && (!installed || greaterThan(parsed, installed)) ? newest : undefined;
};

/**
 * What updating one installed module would take, whether it moves it on, and the ranges of the
 * `mod.json` it would take, none when that is the one installed; with the repository's refs. Throws
 * when its repository does not answer.
 */
export const checkInstalled = async (
  cmd: Command,
  name: string,
  version: string | null,
  record: ModuleInstall,
  { insecure, tokens }: { insecure: InsecureHosts; tokens: Tokens },
  prereleases: boolean,
): Promise<{ module: OutdatedModule; dependencies?: Record<string, string>; refs: Refs }> => {
  const repository = parseRepository(record.repository, insecure);
  if (!repository) throw new Error(refusedHttp(record.repository, insecure) ?? `not a repository's address: ${record.repository}`);
  const refs = await fetchRefs(repository, tokens, within(cmd, FORGE_TIMEOUT_MS));
  const release = isRelease(record.ref);
  const target = release ? record.repository : `${record.repository}@${record.ref}`;

  let latest = resolveRef(refs, release ? undefined : record.ref, undefined, prereleases);
  if (!latest) throw new Error(`${record.repository} has no branch or tag '${record.ref}' any more`);
  let latestVersion = latest.commit === record.commit ? version ?? undefined : undefined;
  let manifest: Partial<ModuleManifest> | undefined;
  let passed: ModuleBuild | undefined;
  if (latest.commit !== record.commit) {
    manifest = await readManifest(cmd, repository, latest.ref, tokens);
    // A newest release written for another module API gives way to the newest this core runs, as in
    // `mod install`; with none, and for a branch, there is nothing to update to.
    if (manifest && !runsHere(manifest)) {
      passed = buildOf(latest.ref, manifest);
      const all = releases(refs, prereleases);
      const older = release
        ? await findRelease<ModuleManifest>(repository, all.slice(all.findIndex((each) => each.tag === passed!.ref) + 1), tokens, runsHere, within(cmd, FORGE_TIMEOUT_MS))
        : undefined;
      latest = older ? { ref: older.release.tag, commit: older.release.commit } : { ref: record.ref, commit: record.commit };
      manifest = older?.manifest;
    }
    latestVersion = latest.commit === record.commit ? version ?? undefined : versionOf(manifest);
  }

  const prerelease = release && !prereleases ? newerPrerelease(refs, version) : undefined;
  const unreleased = prerelease && buildOf(prerelease.tag, await readManifest(cmd, repository, prerelease.tag, tokens), prerelease.version);

  const [published, installed] = [tryParse(latestVersion ?? ''), tryParse(version ?? '')];
  const behind = latest.commit !== record.commit && (!release || !published || !installed || greaterThan(published, installed));
  return {
    module: {
      name,
      version,
      ref: record.ref,
      commit: record.commit,
      target,
      latest: { ref: latest.ref, commit: latest.commit, ...(latestVersion ? { version: latestVersion } : {}) },
      behind,
      ...(passed ? { passed } : {}),
      ...(unreleased ? { unreleased } : {}),
    },
    dependencies: latest.commit === record.commit ? undefined : manifest?.dependencies ?? {},
    refs,
  };
};

/** What a core that does not provide the module API a module asks for is to it, and what cures that; `newCore` is one whose update does. */
const misfit = (build: Pick<ModuleBuild, 'coreApi' | 'core'>, newCore?: string): string =>
  `needs core API ${build.coreApi}, and this core provides ${MODULE_API_VERSION}: ${
    build.core === 'too-new' ? 'EiN is too new for it' : `EiN is too old for it${newCore ? `, and ${newCore} is not` : ''}`
  }`;

/** What this core cannot run of a module, a line each: the installed one, the newest one passed over, and a newer build not released. */
const misfits = (module: OutdatedModule, core: CoreOutdated): string => {
  const cures = (build: ModuleBuild) => core.latest && coreFit(build.coreApi, core.latest.api) === 'fits' ? `EiN ${core.latest.version ?? core.latest.ref}` : undefined;
  const lines: string[] = [];
  if (module.unmet) lines.push(`${module.name} ${module.version ?? short(module.commit)} does not work: it ${misfit(module.unmet)}`);
  if (module.passed) lines.push(`${module.name} ${module.passed.version ?? module.passed.ref} cannot be installed: it ${misfit(module.passed, cures(module.passed))}`);
  if (module.unreleased) {
    const { ref, version, core: fit } = module.unreleased;
    lines.push(`${module.name} ${version ?? ref} is a newer build, not released${fit && fit !== 'fits' ? `; it ${misfit(module.unreleased, cures(module.unreleased))}` : ''}`);
  }
  return lines.map((each) => `${each}\n`).join('');
};

/** The lines for the core update: what it goes to, and each module `listed` it leaves out, with what fixes that. */
const coreLines = (core: CoreOutdated, listed: (name: string) => boolean, whole: boolean): string => {
  if (!core.latest) return '';
  const leaves = core.leaves.filter((each) => listed(each.name));
  if (leaves.length === 0 && !whole) return '';
  const to = core.latest.version ?? core.latest.ref;
  return [
    `EiN ${core.version} → ${to}, core API ${core.api} → ${core.latest.api}${leaves.length === 0 ? ': every installed module runs on it' : ''}`,
    ...leaves.map(({ name, version, coreApi, fix, unreleased, problem }) => {
      const why = `  ${[name, version].filter(Boolean).join(' ')} needs core API ${coreApi}`;
      if (fix) return `${why}: EiN installs ${fix.version} (${fix.ref}), which runs on it, as it starts`;
      const cure = problem
        ? `its releases could not be read: ${problem}`
        : unreleased
        ? `${unreleased.version}, which runs on it, is not released`
        : 'no release of it runs on it';
      return `${why} and will not work: ${cure}`;
    }),
  ].map((each) => `${each}\n`).join('');
};

/** The lines for a module that is behind: what it is now, what updating takes it to and with which others, and what holds it. */
const line = (module: OutdatedModule): string => {
  const from = module.version ?? short(module.commit);
  const to = module.latest.version && module.latest.version !== module.version ? module.latest.version : short(module.latest.commit);
  const together = module.together?.length ? `, with ${module.together.join(', ')}` : '';
  return `${module.name} ${from} → ${to} (${module.latest.ref})${together}\n${(module.held ?? []).map((why) => `  held: ${why}\n`).join('')}`;
};

export const modOutdated = async (cmd: Command): CmdReturn => {
  const flags = parseArgs(cmd.args, { string: ['core'] });
  const names = flags._.map(String);
  const forges = await moduleSources(cmd);
  const { insecure, tokens, prereleases } = forges;

  // An install record names the repository the administrator's tokens are used on, so it is read only
  // where the administrator alone puts one: never where the caller's environment has its modules.
  const manifests = await readManifests(cmd.sys.vfs, cmd.access, MOD_PATH);
  const usable = new Map<string, ModuleManifest>();
  const candidates: { name: string; version: string | null; record: ModuleInstall }[] = [];
  for (const [name, manifest] of manifests) {
    if (await mayUseModule(cmd.sys.vfs, cmd.access, name)) usable.set(name, manifest);
    const record = await readInstallRecord(cmd.sys.vfs, cmd.access, join(MOD_PATH, name));
    if (!record || record.ref === record.commit) continue;
    candidates.push({ name, version: manifest.version ?? null, record });
  }
  candidates.sort((a, b) => a.name.localeCompare(b.name));

  const listed = (name: string) => usable.has(name) && (names.length === 0 || names.includes(name));
  const failed: ModuleOutdated['failed'] = [];
  const asking = readCoreOutdated(cmd, [...usable.values()], forges, flags.core || undefined);
  const checked = await Promise.all(candidates.map(async ({ name, version, record }) => {
    try {
      return await checkInstalled(cmd, name, version, record, { insecure, tokens }, prereleases);
    } catch (error) {
      if (listed(name)) failed.push({ name, reason: error instanceof Error ? error.message : String(error) });
      return undefined;
    }
  }));

  const installed = new Map<string, Manifested>([...manifests].map(([name, manifest]) => [name, { version: manifest.version, dependencies: manifest.dependencies ?? {} }]));
  const newer = new Map<string, Manifested>();
  for (const each of checked) {
    if (each?.module.behind) newer.set(each.module.name, { version: each.module.latest.version, dependencies: each.dependencies ?? {} });
  }
  const modules = checked.flatMap((each) => each && listed(each.module.name) ? [each.module] : []).map((found) => {
    const coreApi = manifests.get(found.name)?.coreApi;
    const fit = coreFit(coreApi);
    const module = fit && fit !== 'fits' ? { ...found, unmet: { coreApi: coreApi!, core: fit } } : found;
    if (!module.behind) return module;
    const { with: together, held } = updatesTogether(module.name, installed, newer, (each) => usable.has(each));
    return { ...module, together, held };
  });

  const core = await asking;

  if (cmd.json) {
    await cmd.writeJSON({ modules, failed, core } satisfies ModuleOutdated);
    return failed.length > 0 && modules.length === 0 ? 1 : 0;
  }

  for (const { name, reason } of failed) await cmd.writeError(`mod outdated: ${name}: ${reason}\n`);
  if (core.problem && names.length === 0) await cmd.writeError(`mod outdated: EiN: ${core.problem}\n`);
  await cmd.write(coreLines(core, listed, names.length === 0));
  const lines = modules.map((module) => (module.behind ? line(module) : '') + misfits(module, core)).join('');
  await cmd.write(lines);
  if (!lines && modules.length > 0) await cmd.write(modules.length === 1 ? `${modules[0].name} is up to date\n` : 'Every module is up to date\n');
  if (modules.length === 0 && failed.length === 0) await cmd.write('No module installed by mod install to check\n');
  return failed.length > 0 && modules.length === 0 ? 1 : 0;
};

modOutdated.spec = {
  name: 'mod-outdated',
  effect: 'read' as const,
  description:
    'The installed modules with a newer release, or a newer commit of the branch or tag they were installed from, than the one installed, those this EiN cannot run, and the ones a newer EiN would leave out',
  flags: [
    {
      name: 'core',
      type: 'string' as const,
      description:
        "The release of EiN to check the installed modules against, or for an administrator a tag, branch or commit too; EiN's newest release when it is newer than this one, without it",
    },
  ],
  args: [
    {
      name: 'names',
      type: 'string' as const,
      variadic: true,
      description: 'Modules to check; every module mod install fetched when none',
    },
  ],
};
