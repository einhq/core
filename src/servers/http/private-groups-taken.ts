import { verifyAccess } from '../../lib/access/mod.ts';
import type { Access } from '../../lib/access/types.ts';
import { privateGidsOn, withPrivateGroupsOff } from '../../lib/auth/private-groups.ts';
import type { GroupId } from '../../lib/mode/types.ts';
import type { NodeVFS } from '../../vfs/mod.ts';

/**
 * The private groups on in `access` that reaching the node at `path` at every one of `levels` takes:
 * all of them when it could not with them off, none when it could. What a session reads so is held
 * (`holdThroughPrivateGroups`), and ends when it turns one of them off.
 */
export async function privateGroupsTaken(vfs: NodeVFS, access: Access, path: string, levels: readonly ('r' | 'w')[] = ['r']): Promise<GroupId[]> {
  const on = privateGidsOn(access);
  if (on.length === 0) return [];
  const without = withPrivateGroupsOff(access);
  try {
    const node = await vfs.get(without, await vfs.resolvePath(without, path));
    if (levels.every((level) => verifyAccess(without, node.props, level))) return [];
  } catch {
    // not reached without them
  }
  return on;
}
