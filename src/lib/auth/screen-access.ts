/**
 * What a device or a screen is given to show or play is read with: `access`, whoever gives it, as
 * its account reads without seeing hidden nodes and without an elevated sign-in's administrator role,
 * since whatever goes there is seen by whoever is in the room and fetched by whoever holds its
 * address. Undefined for the administrator and a member of its group, as whom nothing is ever shown,
 * unless the access shows things as a group: what that group may read is then given as no account,
 * with neither the administrator's uid nor its group. An access showing things as a group stays so.
 */

import { ADMIN_GID, ADMIN_UID } from '../access/constants.ts';
import type { Access } from '../access/types.ts';
import { withoutHidden } from './hidden.ts';

/**
 * The uid a screen reads with when the administrator gives it something as a group. No account has
 * it, nor does the part of a shown-as access that is its group alone (`showAsParts`), so the stream
 * nodes a page is rendered into, which this uid owns, are not read through a group.
 */
const SCREEN_UID = -2;

export const screenAccess = (access: Access): Access | undefined => {
  const { admin: _, elevated: __, ...own } = withoutHidden(access);
  if (own.uid !== ADMIN_UID && !own.gids.includes(ADMIN_GID)) return own;
  if (own.showAs === undefined || own.showAs === ADMIN_GID) return undefined;
  return {
    ...own,
    uid: own.uid === ADMIN_UID ? SCREEN_UID : own.uid,
    gid: own.gid === ADMIN_GID ? own.showAs : own.gid,
    // The administrator shows things as a group it need not be in.
    gids: [...new Set([...own.gids.filter((gid) => gid !== ADMIN_GID), ...(own.uid === ADMIN_UID ? [own.showAs] : [])])],
  };
};
