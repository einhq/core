/**
 * Who changes a group's membership (EIN-2038). The administrator does, everywhere. A group's own
 * admins do in their group, unless its membership is a feature the administrator hands out: the
 * groups made at boot, `devices`, and every group a module is kept to. A group's admin names other
 * admins, but never takes the role from its last one. The membership folders are the
 * administrator's (`verifyAccess` grants admins nothing there), so the commands check the role as
 * it is now and write as the administrator.
 */

import { join } from '@std/path';
import { type Access, ADMIN_ACCESS, ADMIN_UID, isAdmin, isVisitor } from '../../../../lib/access/mod.ts';
import { DEVICES_GROUPNAME } from '../../../../lib/api/devices.ts';
import { accountOfUid } from '../../../../lib/auth/display-account.ts';
import { ADMINS_DIR, groupMembership, isMembership, MEMBERS_DIR } from '../../../../lib/auth/member-gids.ts';
import { groupRole } from '../../../../lib/auth/roles.ts';
import { MODULE_GROUPS_PATH, USERS_PATH } from '../../../../lib/paths.ts';
import { readModuleGroups } from '../../../../modules/audience.ts';
import type { ModuleVFS } from '../../../../vfs/node-vfs.ts';
import { NODE_TYPE_DIRECTORY } from '../../../../vfs/types/directory.ts';
import { NODE_TYPE_SOFTLINK } from '../../../../vfs/types/softlink.ts';
import { isUserNode, type UserAttrs } from '../../../../vfs/types/user.ts';

/** Whether the membership of the group `groupname` stays the administrator's whoever its admins are. */
const membershipIsAdministrators = async (vfs: ModuleVFS, groupname: string, gid: number): Promise<boolean> => {
  if (groupRole(groupname, gid) !== undefined || groupname === DEVICES_GROUPNAME) return true;
  const files = await vfs.children(ADMIN_ACCESS, MODULE_GROUPS_PATH).catch(() => []);
  for (const file of files) {
    if (!file.name.endsWith('.groups')) continue;
    if ((await readModuleGroups(vfs, file.name.slice(0, -'.groups'.length))).includes(groupname)) return true;
  }
  return false;
};

/**
 * Why the group `groupname` cannot be private (`GroupAttrs.private`, EIN-2040), or undefined when it
 * can: one whose membership is a feature (`membershipIsAdministrators`) would take the feature out
 * of every sign-in, and a primary group always counts, so it could never be off.
 */
export const privateGroupRefusal = async (vfs: ModuleVFS, groupname: string, gid: number): Promise<string | undefined> => {
  if (await membershipIsAdministrators(vfs, groupname, gid)) return `'${groupname}' cannot be private: its members are given a feature by it`;
  const users = await vfs.children<UserAttrs>(ADMIN_ACCESS, USERS_PATH).catch(() => []);
  const primary = users.find((entry) => isUserNode(entry.node) && entry.node.attrs.gid === gid);
  if (primary) return `'${groupname}' cannot be private: it is the primary group of '${primary.name}'`;
  return undefined;
};

/**
 * Why nobody is an admin of the group, or undefined when someone may be: the administrators are
 * already everything, and the guest's group is whoever has not signed in, who never writes.
 */
export const adminRoleRefusal = (groupname: string, gid: number): string | undefined => {
  const role = groupRole(groupname, gid);
  if (role === 'administrators') return `'${groupname}' has no admins: its members are administrators`;
  if (role === 'guests') return `'${groupname}' has no admins: its members have not signed in`;
  return undefined;
};

/** Whom a membership change is made by: the administrator, or one of the group's admins, by name. */
type GroupManager = { administrator: true } | { administrator: false; username: string };

/**
 * Who `access` changes the membership of the group at `groupPath` as, or why it may not: the
 * administrator, or an admin of the group now, where its admins manage it.
 */
export const groupManager = async (
  vfs: ModuleVFS,
  access: Access,
  groupname: string,
  groupPath: string,
  gid: number,
): Promise<GroupManager | { refused: string }> => {
  if (isAdmin(access)) return { administrator: true };
  const refused = { refused: `only the administrator or an admin of '${groupname}' changes who is in it` };
  if (isVisitor(access)) return refused;
  const account = await accountOfUid(vfs, access.uid);
  if (!account || !(await groupMembership(vfs, ADMIN_ACCESS, groupPath)).admins.includes(account.username)) return refused;
  if (await membershipIsAdministrators(vfs, groupname, gid)) {
    return { refused: `who is in '${groupname}' is the administrator's to change, its admins' too` };
  }
  return { administrator: false, username: account.username };
};

/**
 * The access a membership change is written with: the caller's own when it is an administrator's,
 * else the administrator's, keeping the caller's session for the record.
 */
export const membershipWriter = (access: Access): Access => isAdmin(access) ? access : { ...ADMIN_ACCESS, ...(access.sid ? { sid: access.sid } : {}) };

/** Make `username` an admin of the group at `groupPath`, whose gid is `gid`; false when it is one already. */
export const linkAdmin = async (vfs: ModuleVFS, writer: Access, groupPath: string, gid: number, username: string): Promise<boolean> => {
  // Like `users`: the group's members read it, and nobody but the administrator writes it.
  await vfs.ensure(writer, NODE_TYPE_DIRECTORY, groupPath, ADMINS_DIR, { props: { uid: ADMIN_UID, gid, mode: 0o750 } });
  const adminsPath = join(groupPath, ADMINS_DIR);
  const existing = await vfs.get(writer, join(adminsPath, username), { readlink: true }).catch(() => undefined);
  if (existing && isMembership(adminsPath, username, existing)) return false;
  if (existing) await vfs.unlink(writer, join(adminsPath, username), adminsPath, { readlink: true });
  await vfs.create(writer, NODE_TYPE_SOFTLINK, adminsPath, username, {
    props: { uid: ADMIN_UID, gid, mode: 0o777, softlink: join(USERS_PATH, username) },
  });
  return true;
};

/** Take the admin role from `username` in the group at `groupPath`; false when it had none. */
export const unlinkAdmin = async (vfs: ModuleVFS, writer: Access, groupPath: string, username: string): Promise<boolean> => {
  const adminsPath = join(groupPath, ADMINS_DIR);
  try {
    await vfs.unlink(writer, join(adminsPath, username), adminsPath, { readlink: true });
    return true;
  } catch (error) {
    if (error instanceof Error && /not found/i.test(error.message)) return false;
    throw error;
  }
};

/**
 * Why `manager` may not take the admin role from `username` (by removing it or the membership), or
 * undefined when it may: a group's admin never leaves the group without one.
 */
export const lastAdminRefusal = async (
  vfs: ModuleVFS,
  manager: GroupManager,
  groupname: string,
  groupPath: string,
  username: string,
): Promise<string | undefined> => {
  if (manager.administrator) return undefined;
  const { admins } = await groupMembership(vfs, ADMIN_ACCESS, groupPath);
  if (admins.length === 1 && admins[0] === username) {
    return `'${username}' is the last admin of '${groupname}': name another first, or ask the administrator`;
  }
  return undefined;
};

/** The folder under the group at `groupPath` whose links make its members. */
export const membersPath = (groupPath: string): string => join(groupPath, MEMBERS_DIR);
