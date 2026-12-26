import { basename, dirname, join } from '@std/path';
import { toText } from '@std/streams/to-text';
import { type Access, ADMIN_ACCESS } from '../../lib/access/mod.ts';
import { writeText } from '../../lib/ssh/files.ts';
import { awayDependency } from '../../modules/away.ts';
import type { NodeVFS } from '../../vfs/node-vfs.ts';
import { NODE_TYPE_DIRECTORY } from '../../vfs/types/directory.ts';

/**
 * Why the pipeline definition at `path` is away, or undefined when it is not: its link is there and
 * leads nowhere, as while the folder of the module that ships it is on a disk that is not mounted, or
 * a module that one depends on is away. The pipeline is still defined, commands its steps need are
 * gone, and its work waits until they are back.
 */
export const definitionAway = async (vfs: NodeVFS, path: string): Promise<string | undefined> => {
  if (!await vfs.exists(ADMIN_ACCESS, path, { follow: false })) return undefined;
  const { softlink } = (await vfs.get(ADMIN_ACCESS, path, { follow: false })).props;
  if (!await vfs.exists(ADMIN_ACCESS, path)) return `its file ${softlink} is missing`;
  if (!softlink) return undefined;
  // A module ships its pipelines in the folder `pipelines`, beside its mod.json.
  const dependency = await awayDependency(vfs, dirname(dirname(softlink)));
  return dependency && `the folder of the module '${dependency}', which its module depends on, is missing`;
};

/** Where the definition at `path`, `<pipelines>/definitions/<name>`, has its YAML kept. */
const keptPath = (path: string): string => join(dirname(dirname(path)), 'kept', basename(path));

/**
 * The YAML the definition at `path` was defined from, for while its file is away. Kept where only an
 * administrator reads or writes: the engine runs what it says, and anyone may write a link.
 */
export const keptDefinition = async (vfs: NodeVFS, path: string): Promise<string | undefined> => {
  const kept = keptPath(path);
  if (!await vfs.exists(ADMIN_ACCESS, kept)) return undefined;
  const handle = await vfs.open(ADMIN_ACCESS, kept, { mode: 'r' });
  try {
    return await toText(handle.readable);
  } finally {
    await handle.close();
  }
};

/** Keep `yaml` as what the definition at `path` was defined from. */
export const keepDefinition = async (vfs: NodeVFS, access: Access, path: string, yaml: string): Promise<void> => {
  if (await keptDefinition(vfs, path) === yaml) return;
  const kept = keptPath(path);
  const dir = dirname(kept);
  await vfs.ensure(access, NODE_TYPE_DIRECTORY, dirname(dir), basename(dir), { props: { uid: access.uid, gid: access.gid, mode: 0o700 } });
  await writeText(vfs, access, kept, yaml, 0o600);
};

/** Forget the YAML kept for the definition at `path`. */
export const forgetDefinition = async (vfs: NodeVFS, access: Access, path: string): Promise<void> => {
  const kept = keptPath(path);
  if (await vfs.exists(access, kept)) await vfs.unlink(access, kept, dirname(kept));
};
