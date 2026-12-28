/**
 * What an update of core would leave out: the module API of core's newest release, or of the ref
 * asked about, read from its repository beside the modules', and the installed modules whose
 * `coreApi` excludes it. As it starts, the new core replaces such a module with the newest release
 * it runs, so one that has such a release goes on working; one that has none stops.
 */

import { join } from '@std/path';
import { greaterThan, tryParse } from '@std/semver';
import { isAdmin } from '../../../../lib/access/mod.ts';
import type { CoreOutdated, LeftOutModule } from '../../../../lib/api/mod.ts';
import { MOD_PATH } from '../../../../lib/paths.ts';
import { fetchFile, fetchRefs, findRelease, ForgeError, parseRepository, type Refs, releases, type Repository, repositoryOf, resolveRef } from '../../../../modules/forge.ts';
import { readInstallRecord } from '../../../../modules/install.ts';
import { coreFit, type ModuleManifest } from '../../../../modules/mod.ts';
import type { Command } from '../../command.ts';
import { readSystemInfo } from '../system/system-info.ts';
import { FORGE_TIMEOUT_MS, type moduleSources, within } from './sources.ts';

type Forges = Awaited<ReturnType<typeof moduleSources>>;

/** Core's repository in an organisation. */
const CORE_REPOSITORY = 'core';

/** The file of core that says which module API it provides. */
export const CORE_API_FILE = 'src/modules/types.ts';

/** The module API a core provides, from the text of its `CORE_API_FILE`. */
export const readCoreApi = (text: string): string | undefined => {
  const version = /^export const MODULE_API_VERSION = '([^']+)';/m.exec(text)?.[1];
  return version && tryParse(version) ? version : undefined;
};

const reasonOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** Core's repository and refs: the first source that has it. */
const locateCore = async (cmd: Command, { sources, tokens }: Forges): Promise<{ repository: Repository; refs: Refs }> => {
  const reasons: string[] = [];
  for (const source of sources) {
    const repository = repositoryOf(source, CORE_REPOSITORY);
    try {
      return { repository, refs: await fetchRefs(repository, tokens, within(cmd, FORGE_TIMEOUT_MS)) };
    } catch (error) {
      if (!(error instanceof ForgeError)) throw error;
      reasons.push(error.message);
    }
  }
  throw new Error(`its releases could not be read from the module sources: ${reasons.join('; ') || 'CFG_MODULE_SOURCES is empty'}`);
};

/** What there is for a module the module API `api` leaves out: the newest release it runs, or else a newer build that is not released. */
const cureFor = async (
  cmd: Command,
  manifest: ModuleManifest,
  api: string,
  { insecure, tokens, prereleases }: Forges,
): Promise<Pick<LeftOutModule, 'fix' | 'unreleased' | 'problem'>> => {
  const record = await readInstallRecord(cmd.sys.vfs, cmd.access, join(MOD_PATH, manifest.name));
  if (!record) return { problem: "it is the deployment's, not installed from a repository" };
  const repository = parseRepository(record.repository, insecure);
  if (!repository) return { problem: `not a repository's address: ${record.repository}` };
  try {
    const refs = await fetchRefs(repository, tokens, within(cmd, FORGE_TIMEOUT_MS));
    const installed = tryParse(manifest.version ?? '');
    // Only a newer one asks for a newer module API than the installed one does; for an older core any may do.
    const possible = releases(refs, true).filter((release) =>
      !installed || coreFit(manifest.coreApi, api) === 'too-old' || greaterThan(tryParse(release.version)!, installed)
    );
    const released = new Set(releases(refs, prereleases).map((release) => release.tag));
    const find = async (taken: boolean) => {
      const candidates = possible.filter((release) => released.has(release.tag) === taken);
      const found = await findRelease<ModuleManifest>(
        repository,
        candidates,
        tokens,
        (each) => (coreFit(each.coreApi, api) ?? 'fits') === 'fits',
        within(cmd, FORGE_TIMEOUT_MS),
      );
      return found && { ref: found.release.tag, version: found.release.version };
    };
    const fix = await find(true);
    if (fix) return { fix };
    const unreleased = await find(false);
    return unreleased ? { unreleased } : {};
  } catch (error) {
    return { problem: reasonOf(error) };
  }
};

/**
 * Core beside its newest release, or beside `ref` (a release's version, a tag, a branch or a
 * commit) whether that is newer or not, with each of `modules` it leaves out. The repository is read
 * with the administrator's tokens, so anyone else may name a release alone, and is told the same of
 * any other ref whether there is one or not. What cannot be read is said in `problem` rather than thrown.
 */
export const readCoreOutdated = async (cmd: Command, modules: ModuleManifest[], forges: Forges, ref?: string): Promise<CoreOutdated> => {
  const { version, api } = readSystemInfo();
  const answer: CoreOutdated = { version, api, leaves: [] };
  try {
    const { repository, refs } = await locateCore(cmd, forges);
    const [newest] = releases(refs);
    let latest: { ref: string; version?: string };
    if (ref !== undefined) {
      const all = releases(refs);
      const named = (tag: string) => all.find((each) => each.tag === tag);
      if (isAdmin(cmd.access)) {
        const found = resolveRef(refs, `v${ref}`) ?? resolveRef(refs, ref);
        if (!found) throw new Error(`${repository.repository} has no release, branch, tag or commit '${ref}'`);
        const release = named(found.ref);
        latest = { ref: found.ref, ...(release ? { version: release.version } : {}) };
      } else {
        const release = named(`v${ref}`) ?? named(ref);
        if (!release) throw new Error(`${repository.repository} has no release '${ref}', and only an administrator may name a branch, another tag or a commit`);
        latest = { ref: release.tag, version: release.version };
      }
    } else {
      if (!newest || !greaterThan(tryParse(newest.version)!, tryParse(version)!)) return answer;
      latest = { ref: newest.tag, version: newest.version };
    }
    const provides = readCoreApi(await fetchFile(repository, latest.ref, CORE_API_FILE, forges.tokens, within(cmd, FORGE_TIMEOUT_MS)) ?? '');
    if (!provides) throw new Error(`${repository.repository} at ${latest.ref} does not say which module API it provides`);
    const leaves = await Promise.all(modules.map(async (manifest): Promise<LeftOutModule[]> => {
      const core = coreFit(manifest.coreApi, provides);
      if (!core || core === 'fits') return [];
      return [{ name: manifest.name, version: manifest.version ?? null, coreApi: manifest.coreApi!, core, ...await cureFor(cmd, manifest, provides, forges) }];
    }));
    return { ...answer, latest: { ...latest, api: provides }, leaves: leaves.flat().sort((a, b) => a.name.localeCompare(b.name)) };
  } catch (error) {
    return { ...answer, problem: reasonOf(error) };
  }
};
