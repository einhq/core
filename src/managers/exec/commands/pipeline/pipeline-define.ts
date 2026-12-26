import { parseArgs } from '../../../../lib/args/mod.ts';
import { PIPELINES_PATH } from '../../../../lib/paths.ts';
import { basename, dirname, join, resolve } from '@std/path';
import { toText } from '@std/streams/to-text';
import { matchLinkAccess } from '../../../../lib/access/hidden-links.ts';
import { NODE_TYPE_DIRECTORY } from '../../../../vfs/types/directory.ts';
import { NODE_TYPE_SOFTLINK } from '../../../../vfs/types/softlink.ts';
import { keepDefinition } from '../../../pipeline/away.ts';
import { parsePipeline } from '../../../pipeline/mod.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';

export const pipelineDefine = async (cmd: Command): CmdReturn => {
  const [yamlArg] = parseArgs(cmd.args)._;
  if (!yamlArg) {
    await cmd.writeError('pipeline-define: missing yaml path\n');
    return 1;
  }
  // Absolute, because the definition is a link to it and a relative link resolves from the
  // definitions directory.
  const yamlPath = resolve(cmd.cwd, yamlArg);

  let yamlContent: string;
  try {
    const handle = await cmd.sys.vfs.open(cmd.access, yamlPath, { mode: 'r' });
    try {
      yamlContent = await toText(handle.readable);
    } finally {
      await handle.close();
    }
  } catch {
    await cmd.writeError(`pipeline-define: cannot read ${yamlPath}\n`);
    return 1;
  }

  let def;
  try {
    def = parsePipeline(yamlContent);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await cmd.writeError(`pipeline-define: ${message}\n`);
    return 1;
  }

  const pipelinesPath = cmd.env.PIPELINES_PATH || PIPELINES_PATH;
  const defsPath = join(pipelinesPath, 'definitions');

  await cmd.sys.vfs.ensure(cmd.access, NODE_TYPE_DIRECTORY, dirname(pipelinesPath), basename(pipelinesPath));
  await cmd.sys.vfs.ensure(cmd.access, NODE_TYPE_DIRECTORY, pipelinesPath, 'definitions');
  await cmd.sys.vfs.ensure(cmd.access, NODE_TYPE_DIRECTORY, pipelinesPath, 'instances');

  // A definition is a link to its YAML. One already there is pointed at this YAML in place, so that
  // the engine never finds the pipeline undefined, which would drop the triggers waiting for it.
  const linkPath = join(defsPath, def.name);
  try {
    await keepDefinition(cmd.sys.vfs, cmd.access, linkPath, yamlContent);
    const there = await cmd.sys.vfs.exists(cmd.access, linkPath, { follow: false });
    if (there && !cmd.json) await cmd.write(`Pipeline '${def.name}' already defined, updating\n`);
    if (there && (await cmd.sys.vfs.get(cmd.access, linkPath, { readlink: true })).props.softlink) {
      await cmd.sys.vfs.update(cmd.access, linkPath, { readlink: true, props: { softlink: yamlPath } });
    } else {
      if (there) await cmd.sys.vfs.unlink(cmd.access, linkPath, defsPath, { readlink: true });
      await cmd.sys.vfs.create(cmd.access, NODE_TYPE_SOFTLINK, defsPath, def.name, {
        props: { uid: cmd.access.uid, gid: cmd.access.gid, mode: 0o777, softlink: yamlPath },
      });
    }
    // A link to a hidden node is listed only to whoever may read it.
    await matchLinkAccess(cmd.sys.vfs, [yamlPath]);
  } catch (error) {
    await cmd.writeError(`pipeline-define: cannot link ${linkPath}: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  if (cmd.json) {
    await cmd.writeJSON({ ok: true, name: def.name });
  } else {
    await cmd.write(`Defined pipeline '${def.name}'\n`);
  }

  return 0;
};

pipelineDefine.spec = {
  name: 'pipeline-define',
  admin: true,
  effect: 'write' as const,
  description: 'Register a pipeline definition from a YAML file',
  args: [
    { name: 'path', type: 'path' as const, description: 'Path to pipeline YAML file' },
  ],
};
