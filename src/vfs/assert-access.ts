import { Access, AccessLevel, ADMIN_UID, isAdmin, verifyAccess } from '../lib/access/mod.ts';
import { isPrivateMediaMode, mergeAcl, MODE_STICKY } from '../lib/mode/mod.ts';
import type { GroupId, ModeACL, Ownership, UserId } from '../lib/mode/mod.ts';
import { NodeAccessDeniedError, NodeHoldsPrivateError, NodeInvalidOperationError, NodeShownAsError } from './errors.ts';
import type { NodeAttrs, NodeId, NodeType } from './node.ts';
import type { NodeAttrsUpdate, NodePropsUpdate } from './types.ts';
import { PROCESSING_ATTR, UNLISTED_ATTR } from './types/directory.ts';
import { NODE_TYPE_GROUP } from './types/group.ts';
import { NODE_TYPE_SESSION } from './types/session.ts';
import { NODE_TYPE_USER } from './types/user.ts';

/**
 * The refusal of `level` on `node` to `access`: one that says it shows things as a group
 * (`NodeShownAsError`) when that is why it may not write, else the VFS's plain one.
 */
export const accessDenied = (access: Access, node: string, level: AccessLevel): NodeAccessDeniedError =>
  level === 'w' && access.showAs !== undefined ? new NodeShownAsError(node, level) : new NodeAccessDeniedError(node, level);

/**
 * @description Assert that access has the required level for the node.
 */
export const assertAccess = (
  access: Access,
  node: { id: NodeId; props: Ownership },
  level: AccessLevel,
) => {
  if (!verifyAccess(access, node.props, level)) {
    throw accessDenied(access, node.id, level);
  }
};

/**
 * Assert that `access` may take `node`'s name out of `dir` — remove it, move it away, or replace it
 * by a move — beyond writing `dir`. In a sticky directory (`MODE_STICKY`) only the node's owner,
 * the directory's owner, an administrator or someone who may write the node may: everyone writes
 * `/tmp`, and the users group the archive's roots, and write on those would otherwise let anyone
 * delete what someone else keeps private there. Unlike Linux, write on the node is enough, since
 * here it already lets them rename it and change everything in it — except on a node that is itself
 * sticky, such as an archive root in `/archive`: the group writes it to add to it, not to remove it.
 */
export const assertStickyAllows = (access: Access, dir: { props: Ownership }, node: { props: Ownership }, path: string) => {
  if (!(dir.props.mode & MODE_STICKY) || isAdmin(access)) return;
  if (access.uid === node.props.uid || access.uid === dir.props.uid) return;
  if (!(node.props.mode & MODE_STICKY) && verifyAccess(access, node.props, 'w')) return;
  throw new NodeAccessDeniedError(path, 'remove from a sticky directory');
};

/**
 * Whether `node` is private media `access` cannot see now: its mode gives the owner nothing and a
 * group something (`isPrivateMediaMode`), and `access` may not read it — its owner while their
 * private group is off, or anyone outside that group. An administrator sees it. A softlink is not:
 * one hidden with the private media it leads to (EIN-2075) holds none of it, and removing it takes
 * nothing away.
 */
export const hidesPrivate = (access: Access, node: { props: Ownership & { softlink?: string } }): boolean =>
  !node.props.softlink && isPrivateMediaMode(node.props.mode) && !verifyAccess(access, node.props, 'r');

/**
 * Assert that `node` may be unlinked by `access` as far as private media goes: not when it is
 * private media `access` cannot see now (`hidesPrivate`), as write on its folder would otherwise
 * let anyone who may write there, its owner with the group off among them, remove it unseen.
 */
export const assertNotHiddenPrivate = (access: Access, node: { props: Ownership }, path: string) => {
  if (hidesPrivate(access, node)) throw new NodeHoldsPrivateError(path, 'remove', true);
};

/**
 * Assert that `access` may give a node the owner and group in `props`. `current` is what the node
 * carries without them: its present owner and group, or, for a new node, its creator and its
 * parent's group.
 *
 * As on Linux, only the administrator gives a node to another user, and anyone else may move it
 * only into a group they are in: otherwise a user could make what they wrote read as someone
 * else's, or file it in a group they are not in. A private group of theirs counts while it is off
 * too (`Access.privateGids`), so hiding something needs no password. A configured default owner is
 * applied by the server, not under this rule (`access-set --default-owner`).
 */
export const assertOwnershipAllowed = (
  access: Access,
  node: string,
  current: { uid: UserId; gid: GroupId },
  props?: { uid?: UserId; gid?: GroupId },
) => {
  if (!props || isAdmin(access)) return;
  if (props.uid !== undefined && props.uid !== current.uid) {
    throw new NodeAccessDeniedError(node, 'change uid');
  }
  if (
    props.gid !== undefined && props.gid !== current.gid && props.gid !== access.gid && !access.gids.includes(props.gid) &&
    !access.privateGids?.includes(props.gid)
  ) {
    throw new NodeAccessDeniedError(node, 'change gid');
  }
};

/** The bits a mode may carry: read, write and execute for each class, and the sticky bit. */
export const MODE_BITS = MODE_STICKY | 0o777;

/** The setuid and setgid bits, which EiN does not have. */
const MODE_SETID = 0o6000;

/** The bits of a mode only the node's owner or an administrator changes: the owner's own, and the sticky bit. */
export const MODE_OWNER_BITS = MODE_STICKY | 0o700;

/**
 * Assert that `access` may give a node the mode in `props`. `current` is the node's owner and mode
 * (for a new node, its creator).
 *
 * Write is enough to change the group's and everyone else's bits, which is what lets **Can edit**
 * share a node further. The owner's bits and the sticky bit stay the owner's: someone else could
 * otherwise take the owner's write away, locking them out of their own node, or take the sticky bit
 * off a folder to remove what others keep in it.
 */
export const assertModeAllowed = (
  access: Access,
  node: string,
  current: { uid: UserId; mode: number },
  props?: { mode?: number },
) => {
  if (props?.mode === undefined || isAdmin(access) || access.uid === current.uid) return;
  if ((props.mode & MODE_OWNER_BITS) !== (current.mode & MODE_OWNER_BITS)) {
    throw new NodeAccessDeniedError(node, "change the owner's bits");
  }
};

/**
 * `props` as a node keeps them. Its mode without the setuid and setgid bits: EiN has neither, so
 * they are never stored, whether a caller names them or a host file's mode carries them in. Its
 * access list with one entry per grantee (`mergeAcl`), however the caller built it or whatever
 * list a new node takes from its parent.
 */
export const storedProps = <P extends { mode?: number; acl?: ModeACL[] }>(props: P): P => {
  const mode = props.mode !== undefined && props.mode & MODE_SETID ? { mode: props.mode & ~MODE_SETID } : {};
  const acl = props.acl && mergeAcl(props.acl);
  return { ...props, ...mode, ...(acl !== props.acl ? { acl } : {}) };
};

/**
 * Assert that a write by `access` may go through the softlink at `path`, which `owner` owns: an
 * administrator's follows only an administrator's links and its own. A link anyone else laid —
 * under a file of theirs that a pipeline step writes beside, say — could otherwise lead the
 * administrator to write wherever it points, `/etc` included. Anyone else's write is held to their
 * own access at the target, so a link grants them nothing.
 */
export const assertSoftlinkWritable = (access: Access, owner: UserId, path: string) => {
  if (isAdmin(access) && owner !== ADMIN_UID && owner !== access.uid) {
    throw new NodeAccessDeniedError(path, `write through a softlink owned by uid ${owner}`);
  }
};

/**
 * Assert that `access` may give `node` another name, as Linux's `protected_hardlinks` does: its
 * owner, an administrator, or someone who may read and write it. Otherwise a name of someone
 * else's node in a folder of theirs would make whatever writes there as the administrator write
 * that node.
 */
export const assertHardLinkable = (access: Access, node: { props: Ownership }, path: string) => {
  if (isAdmin(access) || node.props.uid === access.uid) return;
  if (verifyAccess(access, node.props, 'r') && verifyAccess(access, node.props, 'w')) return;
  throw new NodeAccessDeniedError(path, 'link');
};

/** The node types whose attrs become who someone is: an account, a group, a signed-in session. */
const IDENTITY_TYPES: ReadonlySet<NodeType> = new Set([NODE_TYPE_USER, NODE_TYPE_GROUP, NODE_TYPE_SESSION]);

/**
 * Assert that `access` may create a node of `type` at `path`, or (`link`) hard-link one there: a
 * user, a group or a session only an administrator makes, since the uid, gid or access it is
 * created with is who it is — wherever it is made, as a command may be pointed at another
 * directory of accounts. Copying one is creating one, and a hard link would give the same account
 * a second name.
 */
export const assertIdentityCreatable = (access: Access, path: string, type: NodeType, verb: 'create' | 'link' = 'create') => {
  if (IDENTITY_TYPES.has(type) && !isAdmin(access)) {
    throw new NodeAccessDeniedError(path, `${verb} ${type}`);
  }
};

/**
 * An account's number: a user's uid, a group's gid. Ownership, ACL entries and sessions name it,
 * never the node, so it is fixed when the account is created — a new number would leave everything
 * that names the old one to nobody, or to whichever account takes the number next.
 */
const ACCOUNT_IDS: Partial<Record<NodeType, string>> = {
  [NODE_TYPE_USER]: 'uid',
  [NODE_TYPE_GROUP]: 'gid',
};

/**
 * The attrs that decide as whom a session acts: its access and the secret its cookie must match.
 * With the node's owner and group they are the administrator's. An account needs no such list: it
 * is the administrator's node, which its user cannot write at all.
 */
const ACCOUNT_ATTRS: Partial<Record<NodeType, readonly string[]>> = {
  [NODE_TYPE_SESSION]: ['access', 'secret'],
};

/** Whether `attrs` gives `key` another value than the node has, compared by content: restating a list is no change. */
const changes = (attrs: NodeAttrsUpdate | undefined, node: { attrs: NodeAttrs }, key: string): boolean =>
  attrs !== undefined && key in attrs && JSON.stringify(attrs[key] ?? null) !== JSON.stringify(node.attrs[key] ?? null);

/**
 * Assert that an update leaves an identity alone: an account's or group's number for everyone,
 * and, unless an administrator makes it, a session's access and secret and the owner and group of
 * any of them — write access to a session is not enough to change whom it acts as.
 */
export const assertIdentityUnchanged = (
  access: Access,
  node: { id: NodeId; type: NodeType; props: Ownership; attrs: NodeAttrs },
  props?: NodePropsUpdate,
  attrs?: NodeAttrsUpdate,
) => {
  if (!IDENTITY_TYPES.has(node.type)) return;
  const id = ACCOUNT_IDS[node.type];
  if (id && changes(attrs, node, id)) {
    throw new NodeInvalidOperationError(`${node.type === NODE_TYPE_USER ? "a user's uid" : "a group's gid"} is set when it is created and cannot be changed: ${node.id}`);
  }
  if (isAdmin(access)) return;
  for (const key of ACCOUNT_ATTRS[node.type] ?? []) {
    if (changes(attrs, node, key)) throw new NodeAccessDeniedError(node.id, `change ${key}`);
  }
  for (const key of ['uid', 'gid'] as const) {
    if (props?.[key] !== undefined && props[key] !== node.props[key]) {
      throw new NodeAccessDeniedError(node.id, `change ${key}`);
    }
  }
};

/**
 * Attrs whose effect reaches past the node to what everyone else sees, so write access is not
 * enough to change them: `unlisted` takes a tree out of every user's library views, and
 * `processing` decides which pipelines run on everything under it.
 */
const OWNER_ATTRS: readonly string[] = [UNLISTED_ATTR, PROCESSING_ATTR];

/** Assert that an update changes none of the `OWNER_ATTRS` unless the node's owner or an administrator makes it. */
export const assertOwnerAttrsUnchanged = (
  access: Access,
  node: { id: NodeId; props: Ownership; attrs: NodeAttrs },
  attrs?: NodeAttrsUpdate,
) => {
  if (isAdmin(access) || access.uid === node.props.uid) return;
  for (const key of OWNER_ATTRS) {
    if (changes(attrs, node, key)) throw new NodeAccessDeniedError(node.id, `change ${key}`);
  }
};

/**
 * Attrs only an administrator sets, on a new node or an existing one: `routingKeys` binds a queue, a
 * log or a track to what is published under those keys, and a router's `routingKey` publishes what
 * is written to it under its key and tails the key to whoever reads it. Either way it reaches past
 * the node, whoever may read or write what the key is about (a device's readings, every node's
 * changes, the domain events pipelines run on), so it is for EiN's own services and pipelines.
 */
const ADMIN_ATTRS: readonly string[] = ['routingKeys', 'routingKey'];

/** Assert that a node's creation or update sets none of the `ADMIN_ATTRS` unless an administrator makes it. */
export const assertAdminAttrsUnchanged = (
  access: Access,
  node: { id: NodeId; attrs: NodeAttrs },
  attrs?: NodeAttrsUpdate,
) => {
  if (isAdmin(access)) return;
  for (const key of ADMIN_ATTRS) {
    if (changes(attrs, node, key)) throw new NodeAccessDeniedError(node.id, `change ${key}`);
  }
};
