import { dirname } from '@std/path';
import { toText } from '@std/streams/to-text';
import type { Access } from '../access/types.ts';
import { ADMIN_ACCESS, USERS_GROUPNAME } from '../access/constants.ts';
import { withoutShowAs } from '../access/verify-access.ts';
import type { ModuleVFS } from '../../vfs/node-vfs.ts';
import { NodeAccessDeniedError, NodeNotFoundError, NodeNotSupportedError, NodeSoftlinkLoopError } from '../../vfs/errors.ts';
import { ResourceNotFoundError } from '../../registries/types.ts';
import { createLogger } from '../../managers/logger/mod.ts';
import { ETC_PATH, MOD_INSTALL_PATH, MOD_PATH } from '../paths.ts';
import { parseRc } from './rc-file.ts';
import { getConfigOption } from './registry.ts';
import { environmentPath, moduleConfigDir, secretsPath, systemConfigPath, userConfigPath } from './paths.ts';

const logger = createLogger('settings');

/** Enough of a command to read against — core's `Command` and a module's both satisfy it. */
export type SettingsContext = {
  readonly sys: { readonly vfs: ModuleVFS };
  readonly env: Record<string, string>;
};

/**
 * Settings as they are *now*, rather than as they were when this shell opened.
 *
 * A shell sources `/etc/bashrc` when it opens and again before the next
 * command it is given after a settings file changed, but a script that keeps
 * running — a service's loop — keeps the environment it started with, and so
 * does every command it runs.
 *
 * So anything that reads a setting as *policy*, at the moment it is applied,
 * reads it through here: the files first, the environment behind them. Two small
 * reads, on operations that are already doing several.
 *
 * The precedence is the one sourcing produces — the user's file over the system
 * file over the modules' files over whatever the shell inherited.
 */
export const readSettings = async (ctx: SettingsContext, access: Access, opts?: { user?: boolean }): Promise<Record<string, string>> => {
  // The account's own file is read as the account even by a sign-in that shows things as a group
  // (`Access.showAs`): it holds how the account's things are done, not what the archive holds.
  const layers: [string, Access][] = [[systemConfigPath(ctx.env.ETC_PATH), access]];
  if (opts?.user !== false && ctx.env.HOME) layers.push([userConfigPath(ctx.env.HOME), withoutShowAs(access)]);

  const settings: Record<string, string> = { ...ctx.env };
  for (const [key, { value }] of await readModuleSettings(ctx.sys.vfs, access, ctx.env.ETC_PATH)) settings[key] = value;
  for (const [path, reader] of layers) Object.assign(settings, Object.fromEntries(await readLayer(ctx.sys.vfs, reader, path)));
  return settings;
};

/**
 * The system's settings as its files in `/etc` hold them: the deployment's (`/etc/environment`),
 * the modules' and the administrator's, in the order `/etc/bashrc` sources them, read as the
 * administrator.
 *
 * Nothing of the caller's environment enters, so a command may decide what its caller is allowed
 * by it: any shell can set a variable in front of a command line, and `readSettings` starts from
 * exactly that.
 *
 * Read once per VFS and kept until something under `/etc` or the modules' tree changes, which is
 * where every file read here and every module's `etc/config` live: the guest asks this on each
 * request it makes. A read that failed is not kept, and rejects: a setting the files hold must not
 * pass for one left at its default.
 */
export const readSystemSettings = async (vfs: ModuleVFS): Promise<Readonly<Record<string, string>>> => {
  let cache = systemSettings.get(vfs);
  if (!cache) {
    const entry: SettingsCache = { watched: watchSettings(vfs, () => entry.settings = undefined) };
    systemSettings.set(vfs, cache = entry);
  }
  if (!await cache.watched) return readSystemSettingsFiles(vfs);
  if (cache.settings) return cache.settings;
  const kept = cache;
  const reading = kept.settings = readSystemSettingsFiles(vfs);
  reading.catch(() => {
    if (kept.settings === reading) kept.settings = undefined;
  });
  return reading;
};

type SettingsCache = {
  /** Resolves to whether changes are seen; only then is `settings` kept. */
  readonly watched: Promise<boolean>;
  settings?: Promise<Record<string, string>>;
};

const systemSettings = new WeakMap<ModuleVFS, SettingsCache>();

/** Call `changed` after every write under `/etc` or where the modules are, linked and installed, or tell that it cannot. */
const watchSettings = async (vfs: ModuleVFS, changed: () => void): Promise<boolean> => {
  if (!vfs.subscribe) return false;
  for (const pathPrefix of [ETC_PATH, MOD_PATH, MOD_INSTALL_PATH]) await vfs.subscribe(() => ADMIN_ACCESS, changed, { pathPrefix });
  return true;
};

const readSystemSettingsFiles = async (vfs: ModuleVFS): Promise<Record<string, string>> => {
  const settings = Object.fromEntries(await readLayer(vfs, ADMIN_ACCESS, environmentPath()));
  for (const [key, { value }] of await readModuleSettings(vfs, ADMIN_ACCESS)) settings[key] = value;
  return Object.assign(settings, Object.fromEntries(await readLayer(vfs, ADMIN_ACCESS, systemConfigPath())));
};

/**
 * Whether the administrator opens the archive to the guest, whoever reaches the server without
 * signing in: `CFG_GUEST_BROWSING`, set to `true` for a public demo and off unless it is.
 */
export const guestMayBrowse = async (vfs: ModuleVFS): Promise<boolean> => (await readSystemSettings(vfs)).CFG_GUEST_BROWSING === 'true';

/**
 * The address people outside reach EiN at (`CFG_PUBLIC_URL`), without a trailing `/`; undefined when
 * it is not set, or is not an http or https address.
 */
export const publicUrl = async (vfs: ModuleVFS): Promise<string | undefined> => {
  const value = (await readSystemSettings(vfs)).CFG_PUBLIC_URL?.trim();
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? `${url.origin}${url.pathname.replace(/\/+$/, '')}` : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Whether the SSH and SFTP server accepts passwords as well as keys: `CFG_SSH_PASSWORD_AUTH`, on
 * unless set to `false`.
 */
export const sshPasswordsAllowed = async (vfs: ModuleVFS): Promise<boolean> => (await readSystemSettings(vfs)).CFG_SSH_PASSWORD_AUTH !== 'false';

/**
 * The groups a new account joins besides its own when `user-create` is given none, as a comma
 * list: `CFG_DEFAULT_USER_GROUPS` as the system's files hold it now, `users` when they leave it
 * unset, and empty, for none, when it is set empty. A shell's environment holds the value from when
 * it opened, so it does not enter.
 */
export const defaultUserGroups = async (vfs: ModuleVFS): Promise<string> => (await readSystemSettings(vfs)).CFG_DEFAULT_USER_GROUPS ?? USERS_GROUPNAME;

/**
 * Whether a setting is a secret: a key EiN sends to a service it calls, which no shell may see.
 *
 * The name alone decides it, `CFG_*_KEY`, so boot can leave one out of the shells' environment
 * before any module has declared it. Its value is never exported: the deployment's stays in this
 * process's own environment, and one the administrator sets is in `/etc/keys`, which only the
 * administrator reads and `/etc/bashrc` does not source. The code that calls the service reads it
 * when it makes the request (`serviceKey`).
 */
export const isSecretKey = (key: string): boolean => /^CFG_[A-Z0-9_]+_KEY$/.test(key);

/**
 * A secret's value and where it comes from — the administrator's `/etc/keys`, over the
 * deployment's environment — or nothing when neither set it.
 */
export const readSecret = async (vfs: ModuleVFS, key: string, etcPath?: string): Promise<{ value: string; source: 'system' | 'environment' } | undefined> => {
  if (!isSecretKey(key)) return undefined;
  const set = (await readLayer(vfs, ADMIN_ACCESS, secretsPath(etcPath))).get(key);
  if (set) return { value: set, source: 'system' };
  const deployed = Deno.env.get(key);
  if (deployed) return { value: deployed, source: 'environment' };
  return undefined;
};

/**
 * The secret `key` for a request to the service whose address is the setting `urlKey`, read as
 * the administrator.
 *
 * Only the system's own address gets it. Any shell can put `<urlKey>=…` in front of a command,
 * so a request going anywhere but the address the system's files hold goes without the key;
 * otherwise whoever answers there would receive it. The deployment's key is for the address the
 * deployment names beside it, when it names one: an administrator who points the setting at
 * another service, and gives that one no key of its own, does not send it the deployment's.
 */
export const serviceKey = async (ctx: SettingsContext, key: string, urlKey: string): Promise<string | undefined> => {
  const secret = await readSecret(ctx.sys.vfs, key);
  if (!secret) return undefined;
  const system = await readSystemSettings(ctx.sys.vfs);
  const url = ctx.env[urlKey] ?? '';
  if (url !== (system[urlKey] ?? '')) return undefined;
  const deployed = Deno.env.get(urlKey);
  return secret.source === 'environment' && deployed !== undefined && url !== deployed ? undefined : secret.value;
};

/**
 * Whether `error` says that a path holds no settings for its reader: nothing is there, it is not
 * the reader's to read, or what is there is no file (a folder, a link that leads round to itself).
 * Any other error leaves open what the file holds.
 */
export const holdsNoSettings = (error: unknown): boolean =>
  error instanceof NodeNotFoundError || error instanceof NodeAccessDeniedError || error instanceof NodeNotSupportedError || error instanceof NodeSoftlinkLoopError;

/** Whether the file at `path` is there and says it has content. */
const hasSize = async (vfs: ModuleVFS, access: Access, path: string): Promise<boolean> => {
  try {
    return Boolean((await vfs.get(access, path)).attrs.size);
  } catch (error) {
    if (holdsNoSettings(error)) return false;
    throw error;
  }
};

/**
 * Whether `error`, from reading the settings file at `path`, says that it sets nothing: it
 * `holdsNoSettings`, or it is new. A node is committed before its content is made, so a file without
 * either is new; one with a size has lost its content. Rejects when that cannot be told.
 */
const setsNothing = async (vfs: ModuleVFS, access: Access, path: string, error: unknown): Promise<boolean> =>
  holdsNoSettings(error) || error instanceof ResourceNotFoundError && !await hasSize(vfs, access, path);

/** Whether a file fails until someone mends it: its content is lost, or the host refuses it to this process. */
const needsMending = (error: unknown): boolean => error instanceof ResourceNotFoundError || error instanceof Deno.errors.PermissionDenied;

/**
 * Whether `error`, from a shell reading the settings file at `path`, leaves open what it sets: not
 * when it sets nothing, nor when one module's, group's or account's file waits for someone to mend
 * it, which must not keep a shell from the settings of all the others.
 */
export const leavesSettingsOpen = async (vfs: ModuleVFS, access: Access, path: string, error: unknown, etcPath?: string): Promise<boolean> => {
  const everyones = dirname(path) === dirname(systemConfigPath(etcPath));
  if (!everyones && needsMending(error)) return false;
  return !await setsNothing(vfs, access, path, error).catch(() => false);
};

/** A settings file's keys and values: none when it `setsNothing`; rejects when it cannot be read. */
export const readLayer = async (vfs: ModuleVFS, access: Access, path: string): Promise<Map<string, string>> => {
  try {
    const handle = await vfs.open(access, path, { mode: 'r' });
    try {
      return parseRc(await toText(handle.readable));
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (await setsNothing(vfs, access, path, error)) return new Map();
    throw error;
  }
};

/**
 * The modules' layer: every `/etc/config.d/<module>` file, in name order as `/etc/bashrc` sources
 * them, so a later module's value for a key wins over an earlier one's. Each value carries the
 * module that set it. A dangling link, left by a module whose code is gone, contributes nothing, and
 * neither does a file that cannot be read until someone mends it: one module's must not keep
 * everybody out.
 */
export const readModuleSettings = async (vfs: ModuleVFS, access: Access, etcPath?: string): Promise<Map<string, { value: string; module: string }>> => {
  const settings = new Map<string, { value: string; module: string }>();
  const dir = moduleConfigDir(etcPath);
  let names: string[];
  try {
    names = (await vfs.children(access, dir)).map((entry) => entry.name).sort();
  } catch (error) {
    if (holdsNoSettings(error)) return settings;
    throw error;
  }
  for (const name of names) {
    try {
      for (const [key, value] of await readLayer(vfs, access, `${dir}/${name}`)) settings.set(key, { value, module: name });
    } catch (error) {
      if (!needsMending(error)) throw error;
      logger.error("a module's settings are left out", { module: name, error: (error as Error).message });
    }
  }
  return settings;
};

/**
 * A positive number from `settings`, or the option's default when it is unset or unusable: a limit
 * read from the system's files, never from a caller's environment.
 */
export const positiveSetting = (settings: Readonly<Record<string, string>>, key: string): number => {
  const value = Number(settings[key]);
  return Number.isFinite(value) && value > 0 ? value : Number(getConfigOption(key)!.default);
};

/** A number from `settings` that may be 0, or the option's default when it is unset or unusable. */
export const nonNegativeSetting = (settings: Readonly<Record<string, string>>, key: string): number => {
  const text = settings[key]?.trim();
  const value = Number(text);
  return text && Number.isFinite(value) && value >= 0 ? value : Number(getConfigOption(key)!.default);
};

/** A positive number of seconds from `settings`, as `positiveSetting` reads it: a lifetime. */
export const secondsSetting = (settings: Readonly<Record<string, string>>, key: string): number => Math.round(positiveSetting(settings, key));
