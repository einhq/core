import { basename, dirname, join } from '@std/path';
import { toText } from '@std/streams/to-text';
import { ADMIN_ACCESS, ADMIN_GID, ADMIN_UID } from '../../../../lib/access/mod.ts';
import { createSha256 } from '../../../../lib/hash/mod.ts';
import { ETC_PATH, MODULE_GROUPS_PATH } from '../../../../lib/paths.ts';
import { shq } from '../../../../lib/shell-quote/mod.ts';
import { NodeNotFoundError } from '../../../../vfs/mod.ts';
import { NODE_TYPE_DIRECTORY } from '../../../../vfs/types/directory.ts';
import { type FileAttrs, NODE_TYPE_FILE } from '../../../../vfs/types/file.ts';
import type { ModuleManifest } from '../../../../modules/mod.ts';
import type { Command } from '../../command.ts';
import { isLinkedEtc } from './module-links.ts';

/** The file that says which version of each of a module's `etc/` files setup put in `/etc`. */
const recordName = (name: string): string => `${name}.etc`;

const readBytes = async (cmd: Command, path: string): Promise<Uint8Array<ArrayBuffer>> => {
  const handle = await cmd.sys.vfs.open(ADMIN_ACCESS, path, { mode: 'r' });
  try {
    return new Uint8Array(await new Response(handle.readable).arrayBuffer());
  } finally {
    await handle.close();
  }
};

const sha256 = (bytes: Uint8Array): string => {
  const hash = createSha256();
  hash.update(bytes);
  return hash.hex();
};

/** The checksum setup recorded for each file, by name: lines of `<sha256>  <file>`, as sha256sum writes them. */
const readRecord = async (cmd: Command, name: string): Promise<Map<string, string>> => {
  const recorded = new Map<string, string>();
  let text;
  try {
    const handle = await cmd.sys.vfs.open(ADMIN_ACCESS, join(MODULE_GROUPS_PATH, recordName(name)), { mode: 'r' });
    try {
      text = await toText(handle.readable);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof NodeNotFoundError) return recorded;
    throw error;
  }
  for (const line of text.split('\n')) {
    const match = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
    if (match) recorded.set(match[2], match[1]);
  }
  return recorded;
};

const writeRecord = async (cmd: Command, name: string, recorded: Map<string, string>): Promise<void> => {
  const { vfs } = cmd.sys;
  const file = recordName(name);
  const attrs: FileAttrs = { name: file, mimetype: 'text/plain', size: 0 };
  await vfs.ensure(ADMIN_ACCESS, NODE_TYPE_DIRECTORY, dirname(MODULE_GROUPS_PATH), basename(MODULE_GROUPS_PATH), { props: { uid: ADMIN_UID, gid: ADMIN_GID, mode: 0o755 } });
  await vfs.ensure<FileAttrs>(ADMIN_ACCESS, NODE_TYPE_FILE, MODULE_GROUPS_PATH, file, { props: { uid: ADMIN_UID, gid: ADMIN_GID, mode: 0o644, tier: 'db' }, attrs });
  const lines = [...recorded].sort(([a], [b]) => a.localeCompare(b)).map(([entry, sum]) => `${sum}  ${entry}\n`);
  await vfs.rewrite(ADMIN_ACCESS, join(MODULE_GROUPS_PATH, file), () => lines.join(''));
};

/**
 * Put a module's `etc/` files in `/etc`, all but those that are linked there (`isLinkedEtc`).
 *
 * A file that is not there yet is copied. One that is still as a version of the module had it is
 * replaced by this version's: the version setup recorded, or with none recorded, one the manifest
 * lists in `etcVersions`. Any other has been changed here and is left as it is, with a warning when
 * the module's own is another than the one it was changed from. A folder is copied once.
 *
 * Returns the problems, if any.
 */
export const installEtcFiles = async (cmd: Command, manifest: ModuleManifest, modulePath: string): Promise<string[]> => {
  const problems: string[] = [];
  const etcPath = join(modulePath, 'etc');
  if (!await cmd.sys.vfs.exists(cmd.access, etcPath)) return problems;

  const say = async (line: string) => {
    if (!cmd.json) await cmd.write(`  ${line}\n`);
  };
  const recorded = await readRecord(cmd, manifest.name);
  let changed = false;
  const record = (file: string, sum: string) => {
    if (recorded.get(file) === sum) return;
    recorded.set(file, sum);
    changed = true;
  };

  for (const child of await cmd.sys.vfs.children(cmd.access, etcPath)) {
    const file = child.name;
    if (isLinkedEtc(file)) continue;
    const source = join(etcPath, file);
    const dest = join(cmd.env.ETC_PATH || ETC_PATH, file);
    const isFile = child.node.type === NODE_TYPE_FILE;

    try {
      if (!await cmd.sys.vfs.exists(cmd.access, dest)) {
        const res = await cmd.execute(`cp ${shq(source)} ${shq(dest)}`);
        if (res.code !== 0) throw new Error(res.stderr.trim());
        if (isFile) record(file, sha256(await readBytes(cmd, source)));
        await say(`Copied etc/${file} to ${dest}`);
        continue;
      }
      if (!isFile) {
        await say(`etc/${file} already exists, skipping`);
        continue;
      }

      const shipped = await readBytes(cmd, source);
      const shippedSum = sha256(shipped);
      const installedSum = sha256(await readBytes(cmd, dest));
      const last = recorded.get(file);
      const untouched = last === undefined ? manifest.etcVersions?.[file]?.includes(installedSum) === true : installedSum === last;

      if (installedSum === shippedSum) {
        record(file, shippedSum);
        await say(`${dest} is up to date`);
      } else if (untouched) {
        await cmd.sys.vfs.replace(ADMIN_ACCESS, dest, shipped);
        record(file, shippedSum);
        await say(`Updated ${dest}`);
      } else if (last === shippedSum) {
        await say(`${dest} has been changed here, left as it is`);
      } else {
        await cmd.writeError(`mod setup: ${manifest.name}: ${dest} has been changed here and is left as it is; this version of the module has another, ${source}\n`);
      }
    } catch (error) {
      problems.push(`failed to install etc/${file}: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }

  if (changed) {
    try {
      await writeRecord(cmd, manifest.name, recorded);
    } catch (error) {
      problems.push(`failed to record its etc/ files: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
  return problems;
};
