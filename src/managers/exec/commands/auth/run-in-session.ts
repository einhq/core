import { basename, dirname, join } from '@std/path';
import { type Access, ADMIN_ACCESS } from '../../../../lib/access/mod.ts';
import { SESSIONS_PATH } from '../../../../lib/paths.ts';
import { NODE_TYPE_SESSION, type SessionAttrs } from '../../../../vfs/types/session.ts';
import { Shell } from '../../../shell/shell.ts';
import type { Command } from '../../command.ts';

/**
 * Run the command line `line` as `access`, in a shell of its own on a session made for it
 * (`/sessions/<name>-<uuid>`) and removed after, with `env` as its environment, but for the
 * settings, which come from the files: what it prints is
 * the caller's output, and interrupting the caller interrupts the line. Returns its exit code.
 */
export const runInSession = async (cmd: Command, access: Access, line: string, opts: { name: string; env: Record<string, string> }): Promise<number> => {
  const sessionPath = join(SESSIONS_PATH, `${opts.name}-${crypto.randomUUID()}`);
  await cmd.sys.vfs.ensure<SessionAttrs>(ADMIN_ACCESS, NODE_TYPE_SESSION, dirname(sessionPath), basename(sessionPath), {
    props: { mode: 0o700 },
    attrs: {
      secret: crypto.randomUUID().replaceAll('-', ''),
      access,
      createdAt: Date.now(),
      lastActivity: Date.now(),
      env: {},
    },
  });
  const shell = new Shell({
    cem: cmd.sys.cem,
    vfs: cmd.sys.vfs,
    bufferManager: cmd.sys.bufferManager,
    sessionPath,
    origin: 'system',
    env: opts.env,
    settingsFromFiles: true,
  });
  try {
    await shell.open();
    // The signal, not the shell's running command: an interrupt while the shell opens finds none.
    const result = await shell.runAndCapture(line, undefined, { signal: cmd.interruptSignal });
    if (result.stdout) await cmd.write(result.stdout);
    if (result.stderr) await cmd.writeError(result.stderr);
    return result.code;
  } finally {
    await shell.close().catch(() => {});
    await cmd.sys.vfs.unlink(ADMIN_ACCESS, sessionPath, dirname(sessionPath), { recursive: true }).catch(() => {});
  }
};
