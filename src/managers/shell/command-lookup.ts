/**
 * Finding an external command on `$PATH`: module bins, since core commands resolve before this.
 *
 * Each `PATH` entry costs one `exists(join(dir, name))`; a `PATH` entry that does not exist
 * falls through, since `exists` swallows `NodeNotFoundError`. The answer changes only when a
 * module is installed or removed, so it is cached, negative answers included: a miss on an early
 * `PATH` entry is most of the work when the bin lives in a late one.
 *
 * Only core's and the modules' own bin directories (`isSharedDir`) are read as the administrator,
 * and only their answers are kept, for every caller. Anyone may name any other directory in their
 * `PATH`, so such a one is read as the caller, each time: one closed to them holds nothing, as far
 * as they are told.
 *
 * The cache is TTL-bounded rather than invalidated from VFS events on purpose. `/modules/<name>`
 * are softlinks into a filesystem-store mount of the host's `modules/` directory, so a bin added
 * or removed on the host produces no VFS event to subscribe to. A short TTL bounds that staleness.
 * `clearCommandLookupCache()` makes an install visible at once.
 */

import { join } from '@std/path';
import { type Access, ADMIN_ACCESS } from '../../lib/access/mod.ts';
import { BIN_PATH, CORE_BIN_PATH, MOD_PATH } from '../../lib/paths.ts';
import { type ModuleVFS, NodeAccessDeniedError, type NodePath } from '../../vfs/mod.ts';

/** How long a resolution stays good. Short enough that a stale answer self-heals unnoticed. */
const DEFAULT_TTL_MS = 5000;

const ttlMs = (): number => {
  const raw = Number(Deno.env.get('COMMAND_LOOKUP_TTL_MS'));
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_TTL_MS;
};

/** How many answers each cache keeps: names and module directories are the caller's to make up. */
const MAX_ENTRIES = 10_000;

/** Keep `value` under `key`, starting over when `cache` is full. */
const keep = <T>(cache: Map<string, T>, key: string, value: T): void => {
  if (cache.size >= MAX_ENTRIES) cache.clear();
  cache.set(key, value);
};

type Entry = { path?: NodePath; at: number };

/**
 * Process-wide, not per shell: the pipeline runs each step in its own shell, so a per-shell cache
 * would miss on every step and this is exactly the caller that fans out over module commands.
 */
const cache = new Map<string, Entry>();

/** The directories are part of the key — two `PATH`s that differ in them must not share an answer. */
const keyOf = (dirs: string[], name: string): string => `${dirs.join(':')}\0${name}`;

/** Drop every memoised resolution. Called when the set of installed commands changes. */
export const clearCommandLookupCache = (): void => {
  cache.clear();
  prefixCache.clear();
};

/**
 * Whether `dir`, as `PATH` spells it, is core's bin directory or a module's. The constants, not the
 * caller's variables, and the exact form: `<module>/bin/../…` leads anywhere.
 */
export const isSharedDir = (dir: string): boolean => {
  if (dir === BIN_PATH || dir === CORE_BIN_PATH) return true;
  if (!dir.startsWith(`${MOD_PATH}/`)) return false;
  const [module, bin, ...rest] = dir.slice(MOD_PATH.length + 1).split('/');
  return module !== '' && module !== '.' && module !== '..' && bin === 'bin' && rest.length === 0;
};

/** `path`'s directories in order, each once, neighbours that are shared, or are not, together. */
const runsOf = (path: string): { shared: boolean; dirs: string[] }[] => {
  const runs: { shared: boolean; dirs: string[] }[] = [];
  for (const dir of new Set(path.split(':').filter(Boolean))) {
    const shared = isSharedDir(dir);
    const last = runs.at(-1);
    if (last?.shared === shared) last.dirs.push(dir);
    else runs.push({ shared, dirs: [dir] });
  }
  return runs;
};

/** The first of `dirs` holding `name`, as `access` sees them: a directory closed to it is passed over. */
const findIn = async (vfs: ModuleVFS, access: Access, dirs: string[], name: string): Promise<NodePath | undefined> => {
  for (const dir of dirs) {
    const candidate = join(dir, name);
    try {
      if (await vfs.exists(access, candidate)) return candidate;
    } catch (error) {
      if (!(error instanceof NodeAccessDeniedError)) throw error;
    }
  }
  return undefined;
};

/** `findIn` over shared directories, memoised. */
const findShared = async (vfs: ModuleVFS, dirs: string[], name: string): Promise<NodePath | undefined> => {
  const key = keyOf(dirs, name);
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < ttlMs()) return cached.path;

  const path = await findIn(vfs, ADMIN_ACCESS, dirs, name);
  keep(cache, key, { path, at: Date.now() });
  return path;
};

/**
 * Resolve `name` against `path` (a `$PATH` string) for `access`, or `undefined` if no entry holds it.
 * A name with a slash is a path, which no `PATH` entry holds.
 *
 * It answers "does this exist", not "may this caller run it": the caller still asserts execute
 * access on the node it gets back.
 */
export const lookupCommandPath = async (
  vfs: ModuleVFS,
  access: Access,
  path: string,
  name: string,
): Promise<NodePath | undefined> => {
  if (name.includes('/')) return undefined;

  for (const { shared, dirs } of runsOf(path)) {
    const found = shared ? await findShared(vfs, dirs, name) : await findIn(vfs, access, dirs, name);
    if (found) return found;
  }
  return undefined;
};

/** `commandsNamed`' answers for shared directories, by those and prefix; dropped with the lookups. */
const prefixCache = new Map<string, { names: string[]; at: number }>();

/** The names in `dirs` starting with `prefix`, as `access` sees them: a directory it may not list adds none. */
const namesIn = async (vfs: ModuleVFS, access: Access, dirs: string[], prefix: string): Promise<string[]> => {
  const names: string[] = [];
  for (const dir of dirs) {
    let entries;
    try {
      entries = await vfs.children(access, dir);
    } catch {
      continue;
    }
    for (const entry of entries) if (entry.name.startsWith(prefix) && entry.name.length > prefix.length) names.push(entry.name);
  }
  return names;
};

/** `namesIn` over shared directories, memoised. */
const sharedNames = async (vfs: ModuleVFS, dirs: string[], prefix: string): Promise<string[]> => {
  const key = keyOf(dirs, `${prefix}*`);
  const cached = prefixCache.get(key);
  if (cached && Date.now() - cached.at < ttlMs()) return cached.names;

  const names = await namesIn(vfs, ADMIN_ACCESS, dirs, prefix);
  keep(prefixCache, key, { names, at: Date.now() });
  return names;
};

/**
 * Every command on `path` whose name starts with `prefix`, each name once (the first `PATH` entry
 * holding it wins, as when it runs), in name order. How core finds the commands that play a role
 * by their name — `search-*` for `search`'s text providers — rather than a list a module declares.
 * Read as `access`, and memoised and dropped, like `lookupCommandPath`'s answers.
 */
export const commandsNamed = async (vfs: ModuleVFS, access: Access, path: string, prefix: string): Promise<string[]> => {
  const names = new Set<string>();
  for (const { shared, dirs } of runsOf(path)) {
    for (const name of shared ? await sharedNames(vfs, dirs, prefix) : await namesIn(vfs, access, dirs, prefix)) names.add(name);
  }
  return [...names].sort();
};
