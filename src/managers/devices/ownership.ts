import { ADMIN_GID, DEVICES_GROUPNAME } from '../../lib/access/mod.ts';
import { groupGid } from '../../lib/auth/member-gids.ts';
import type { Ownership } from '../../lib/mode/mod.ts';
import type { ModuleVFS } from '../../vfs/node-vfs.ts';

/**
 * What a new device's node gets: it is the administrator's and the devices group's, who read, switch
 * and share it; anyone else reads it only once it is shared with them, which its endpoints then are too.
 */
export const newDeviceOwnership = async (vfs: ModuleVFS): Promise<Pick<Ownership, 'mode' | 'gid'>> => ({
  mode: 0o770,
  gid: await groupGid(vfs, DEVICES_GROUPNAME) ?? ADMIN_GID,
});
