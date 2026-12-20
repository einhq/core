import { verifyAccess } from '../../lib/access/mod.ts';
import type { Access } from '../../lib/access/types.ts';
import { withoutHidden } from '../../lib/auth/hidden.ts';
import type { NodeVFS } from '../../vfs/mod.ts';

/**
 * Whether reaching the node at `path` at every one of `levels` takes `access` seeing hidden nodes:
 * it does, and could not without. What a session reads so is held (`holdThroughHidden`), and ends
 * when it hides them again.
 */
export async function hiddenTaken(vfs: NodeVFS, access: Access, path: string, levels: readonly ('r' | 'w')[] = ['r']): Promise<boolean> {
  if (access.seesHidden !== true) return false;
  const without = withoutHidden(access);
  try {
    const node = await vfs.get(without, await vfs.resolvePath(without, path));
    if (levels.every((level) => verifyAccess(without, node.props, level))) return false;
  } catch {
    // not reached without it
  }
  return true;
}
