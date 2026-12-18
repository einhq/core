import { ETC_PATH, HOMES_PATH } from '../../../../lib/paths.ts';
import { join } from '@std/path';
import {
  bashrcSourceLines,
  environmentPath,
  isSecretKey,
  quoteRcValue,
  RENAMED_SETTINGS,
  renameRcEntry,
  systemConfigPath,
  userConfigPath,
  withLinesLast,
} from '../../../../lib/config/mod.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';
import { readLayer, writeLayer } from './store.ts';

/** Settings: everything with the CFG_ prefix, except a secret, which no shell may be given. */
const isSettingKey = (key: string): boolean => key.startsWith('CFG_') && !isSecretKey(key);

/**
 * Write what the administrator's settings and every home's hold under a setting's former name
 * (`RENAMED_SETTINGS`) under its name, an empty value too. Answers the files it changed.
 */
const moveRenamedSettings = async (cmd: Command, etcPath: string): Promise<string[]> => {
  const homesPath = cmd.env.HOMES_PATH || HOMES_PATH;
  const homes = await cmd.sys.vfs.children(cmd.access, homesPath).catch(() => []);
  const changed: string[] = [];
  for (const path of [systemConfigPath(etcPath), ...homes.map((home) => userConfigPath(join(homesPath, home.name)))]) {
    const text = await readLayer(cmd, path);
    const next = RENAMED_SETTINGS.reduce((current, [from, to]) => renameRcEntry(current, from, to), text);
    if (next === text) continue;
    // The file is there, so the props a new one would be made with go unused.
    await writeLayer(cmd, path, next, { uid: cmd.access.uid, gid: cmd.access.gid, mode: 0o600 });
    changed.push(path);
  }
  return changed;
};

/**
 * Copy the settings this process was started with into `/etc/environment`, which
 * `/etc/bashrc` sources.
 *
 * Shells take their environment from `/etc/bashrc`, not from the Deno process,
 * and an external tool takes it from the shell that spawned it. Without this, a
 * `CFG_*` value the container was launched with would reach the boot shell and
 * the services it started, but not a service restarted later from the settings
 * page.
 *
 * Run once at boot. The file is rewritten whole, so it holds exactly this boot's
 * settings: one the deployment stops passing is gone. A secret (`CFG_*_KEY`) is
 * never written: the file is for every shell to read. It is only written when it
 * differs. This also moves the `source` lines to the end of `/etc/bashrc`, the
 * environment's first, which is what makes an operator's setting win over what
 * the container was launched with: sourcing is last-wins.
 */
export const configPublish = async (cmd: Command): CmdReturn => {
  const etcPath = cmd.env.ETC_PATH || ETC_PATH;
  const envPath = environmentPath(etcPath);
  const rcPath = join(etcPath, 'bashrc');

  try {
    // The tty's launch environment, not the shell's: that has sourced the settings files too.
    const launched = cmd.launchEnv;
    const published = Object.keys(launched).filter((key) => isSettingKey(key) && launched[key]).sort();
    // The shebang has it highlighted as bash, as /etc/bashrc is.
    const text = ['#!bash\n', ...published.map((key) => `export ${key}=${quoteRcValue(launched[key])}\n`)].join('');

    // Both are sourced by every shell, so everyone reads them.
    const props = { uid: cmd.access.uid, gid: cmd.access.gid, mode: 0o644 };
    if (text !== await readLayer(cmd, envPath)) await writeLayer(cmd, envPath, text, props);

    const rc = await readLayer(cmd, rcPath);
    const next = withLinesLast(rc, bashrcSourceLines(etcPath));
    if (next !== rc) await writeLayer(cmd, rcPath, next, props);

    const renamed = await moveRenamedSettings(cmd, etcPath);

    if (cmd.json) {
      await cmd.writeJSON({ ok: true, published, renamed });
    } else {
      if (published.length > 0) await cmd.write(`Published to ${envPath}: ${published.join(', ')}\n`);
      if (renamed.length > 0) await cmd.write(`Renamed settings moved to their names in: ${renamed.join(', ')}\n`);
    }

    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await cmd.writeError(`config publish: ${message}\n`);
    return 1;
  }
};

configPublish.spec = {
  name: 'config-publish',
  effect: 'write' as const,
  description: "Copy settings from this process's environment into /etc/environment, and move values saved under a setting's former name to its name",
  args: [],
};
