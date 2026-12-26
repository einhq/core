import { basename, dirname } from '@std/path';
import { type Access, ADMIN_ACCESS, ADMIN_GID, ADMIN_UID, storedAccess } from '../../lib/access/mod.ts';
import type { NodeVFS } from '../../vfs/node-vfs.ts';
import type { NodePath } from '../../vfs/node.ts';
import { newSessionSecret, NODE_TYPE_SESSION, type SessionAttrs } from '../../vfs/types/session.ts';

/** What a session of the system's own work holds: an administrator that sees hidden nodes, as `ADMIN_ACCESS` does. */
const SYSTEM_SESSION_ACCESS: Access = { uid: ADMIN_UID, gid: ADMIN_GID, gids: [ADMIN_GID], seesHidden: true };

const accessKey = (access: Access): string => JSON.stringify(access);

/**
 * The session node at `sessionPath` for the system's own work, made if it is missing. One kept from
 * an earlier start is given the system's access again when it holds another: core up to 0.3.4 wrote
 * it without `seesHidden`.
 */
export const ensureSystemSession = async (vfs: NodeVFS, sessionPath: NodePath): Promise<void> => {
  const access = SYSTEM_SESSION_ACCESS;
  const session = await vfs.ensure<SessionAttrs>(ADMIN_ACCESS, NODE_TYPE_SESSION, dirname(sessionPath), basename(sessionPath), {
    props: { mode: 0o700 },
    attrs: { secret: newSessionSecret(), access, createdAt: Date.now(), lastActivity: Date.now(), env: {} },
  });
  if (accessKey(storedAccess(session.attrs.access)) === accessKey(access)) return;
  await vfs.update<SessionAttrs>(ADMIN_ACCESS, sessionPath, { attrs: { access } });
};
