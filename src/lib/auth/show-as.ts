/**
 * Showing things as a group sees them (`Access.showAs`, EIN-2043): a slideshow or a cast that shows
 * only what the chosen group may read, so what nobody thought to keep from it stays out. What is
 * here makes such an access from an account's, for one of the groups the account is in.
 */

import { join } from '@std/path';
import { ADMIN_ACCESS, ADMIN_GID } from '../access/constants.ts';
import type { Access } from '../access/types.ts';
import { isVisitor } from '../access/verify-access.ts';
import type { GroupId } from '../mode/types.ts';
import { GROUPS_PATH } from '../paths.ts';
import type { ModuleVFS } from '../../vfs/node-vfs.ts';
import { type GroupAttrs, isGroupNode, isPrivateGroup } from '../../vfs/types/group.ts';

/** Why an access cannot show things as a group: said to whoever asked. */
export class ShowAsError extends Error {}

/** `access` showing things as the group `gid` sees them, its own admin role and elevation left behind. */
export const showAsGroup = (access: Access, gid: GroupId): Access => {
  const { admin: _, elevated: __, adminGids: ___, ...rest } = access;
  return { ...rest, showAs: gid };
};

/**
 * `access` showing things as the group `groupname` sees them. The account must be signed in and in
 * the group, as of `access`: one of its groups that is on. Neither the administrators' group nor a
 * private group is shown as, the one seeing everything and the other being what is kept from
 * others. An access that already shows things as a group shows them as no other.
 */
export const showAsGroupNamed = async (vfs: ModuleVFS, access: Access, groupname: string): Promise<Access> => {
  if (isVisitor(access)) throw new ShowAsError('sign in first');
  const group = await vfs.get<GroupAttrs>(ADMIN_ACCESS, join(GROUPS_PATH, groupname)).catch(() => undefined);
  if (!group || !isGroupNode(group)) throw new ShowAsError(`no group '${groupname}'`);
  const gid = group.attrs.gid;
  if (access.showAs !== undefined) {
    if (access.showAs === gid) return access;
    throw new ShowAsError(`this already shows things as another group, so not as '${groupname}'`);
  }
  if (gid === ADMIN_GID) throw new ShowAsError(`'${groupname}' sees everything: show things as one of your other groups`);
  if (isPrivateGroup(group)) throw new ShowAsError(`'${groupname}' is a private group, what is kept from others: show things as one of your other groups`);
  if (!access.gids.includes(gid)) throw new ShowAsError(`you are not in the group '${groupname}'`);
  return showAsGroup(access, gid);
};
