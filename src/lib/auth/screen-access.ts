/**
 * What a device or a screen is given to show or play is read with: `access`, whoever gives it, as
 * its account reads without seeing hidden nodes and without an elevated sign-in's administrator role,
 * since whatever goes there is seen by whoever is in the room and fetched by whoever holds its
 * address. Undefined for the administrator and a member of its group, as whom nothing is ever shown.
 * An access showing things as a group stays so.
 */

import { ADMIN_GID, ADMIN_UID } from '../access/constants.ts';
import type { Access } from '../access/types.ts';
import { withoutHidden } from './hidden.ts';

export const screenAccess = (access: Access): Access | undefined => {
  if (access.uid === ADMIN_UID || access.gids.includes(ADMIN_GID)) return undefined;
  const { admin: _, elevated: __, ...own } = withoutHidden(access);
  return own;
};
