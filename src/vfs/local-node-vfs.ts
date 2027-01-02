/**
 * LocalNodeVFS: a `NodeVFS` over one `NodeStore`, adding what the store does not know — mounts,
 * path resolution, access checks, locking, events and the audit trail.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { basename, dirname, isAbsolute, join, normalize, relative } from '@std/path';
import { ulid } from '@std/ulid';
import { Access, AccessLevel } from '../lib/access/types.ts';
import { ADMIN_ACCESS, modeUnder, VISITOR_ATTRS_ATTR } from '../lib/access/constants.ts';
import { markBelow } from '../lib/access/hidden-below.ts';
import { matchLinkAccess } from '../lib/access/hidden-links.ts';
import { keepBelow } from '../lib/access/words-below.ts';
import { COMMENTS_DIR, isKeptComment, keepsWords, keptAccess, keptChange, unkeptAccess } from '../lib/comments/kept.ts';
import { DEV_PATH, isTrashPath } from '../lib/paths.ts';
import type { RelationAttrs } from '../lib/api/relation.ts';
import type { EntryAttrs } from '../lib/trash/mod.ts';
import { isAdmin, isVisitor, listingAccess, verifyAccess, withoutShowAs } from '../lib/access/verify-access.ts';
import { asksWithheld, readsAsAccount, shownTo, withholdsAttrs, withoutLinkGrant } from '../lib/access/visitor-attrs.ts';
import { IdLockManager } from '../lib/async/mod.ts';
import { globToRegex } from '../lib/glob/mod.ts';
import { createSha256, createSha256Stream } from '../lib/hash/mod.ts';
import { getMimeFromBuffer, getMimeFromExt, isUntypedMimetype, MIME_SAMPLE_BYTES, refineMimeByName } from '../lib/media/mime.ts';
import { GroupId, isHiddenMode, MODE_HIDDEN, MODE_STICKY, type ModeACL, Ownership, UserId } from '../lib/mode/mod.ts';
import { createLogger } from '../managers/logger/mod.ts';
import { RouterManagerIf } from '../managers/router/mod.ts';
import { SimilarityMatch, SimilarPair } from '../registries/embedding/mod.ts';
import { GeoBounds, NearbyMatch, PositionFilter, PositionPoint, WithinMatch } from '../registries/position/mod.ts';
import { TrackHandle } from '../registries/track/track-handle.ts';
import type { TrackSummary } from '../registries/track/types.ts';
import {
  PoolClaimRequest,
  PoolCounts,
  PoolFailOptions,
  PoolJob,
  PoolJobFilter,
  PoolJobId,
  PoolJobInput,
  PoolJobSelector,
  PoolPurgeOptions,
  PoolRegistryIf,
  PoolSweepResult,
} from '../registries/pool/mod.ts';
import type { QueueDeadAction, QueueDeadEntry, QueueEntryId, QueuePeekEntry, QueueRegistryIf } from '../registries/queue/types.ts';
import { type FileTier, mayBeLost, tierOf, tierOfNew } from '../registries/file/tier.ts';
import { TieredFileRegistry } from '../registries/file/tiered-file-registry.ts';
import type { FileRegistryIf, FileStat, FileStatX } from '../registries/file/types.ts';
import { modeFlags, ResourceHandleIf, ResourceMode, ResourceNotFoundError, ResourceStat } from '../registries/types.ts';
import { type ChangedLink, VfsEventEmitter, type WalkedLeg, type WalkedPath } from '../vfs/event-emitter.ts';
import { SizeTrackingHandle } from '../vfs/size-tracking-handle.ts';
import { type ContentChange, ContentChanges } from './content-changes.ts';
import { ContentWriteHandle } from './content-write-handle.ts';
import type { AccessLogPurge, AccessLogQuery, AccessRecord } from './access-log.ts';
import { type AuditInput, type AuditOp, type AuditQuery, type AuditRecord, auditRecord, isPathWithin } from './audit.ts';
import { NODE_TYPE_POSITION } from './types/position.ts';
import { NODE_TYPE_CONTROL, NODE_TYPE_DEVICE } from './types/device.ts';
import { NODE_TYPE_NULL } from './types/null.ts';
import { NODE_TYPE_SOCKET } from './types/socket.ts';
import { NODE_TYPE_SOFTLINK } from './types/softlink.ts';
import { NODE_TYPE_STREAM } from './types/stream.ts';
import { NODE_TYPE_LOG } from './types/log.ts';
import { DeviceWriteHandle } from './device-write-handle.ts';
import { assertEntryName, isEntryName } from './entry-name.ts';
import {
  accessDenied,
  assertAccess,
  assertAdminAttrsUnchanged,
  assertHardLinkable,
  assertIdentityCreatable,
  assertIdentityUnchanged,
  assertModeAllowed,
  assertNotHidden,
  assertOwnerAttrsUnchanged,
  assertOwnershipAllowed,
  assertSoftlinkWritable,
  assertStickyAllows,
  hidesHidden,
  storedProps,
} from './assert-access.ts';
import { NODE_TYPE_DIRECTORY } from './types/directory.ts';
import { EPHEMERAL_NODE_TYPES } from './types/ephemeral.ts';
import { type FileAttrs, isDerivedFile, NODE_TYPE_FILE } from './types/file.ts';
import { NODE_TYPE_POOL } from './types/pool.ts';
import { NODE_TYPE_QUEUE } from './types/queue.ts';
import {
  NodeAccessDeniedError,
  NodeAlreadyExistsError,
  NodeBackendUnhealthyError,
  NodeBusyError,
  NodeBytesHeldError,
  NodeFrozenError,
  NodeHoldsHiddenError,
  NodeInvalidOperationError,
  NodeNotFoundError,
  NodeNotSupportedError,
  NodeReadonlyError,
  NodeSoftlinkLoopError,
  NodeTierImmutableError,
  NodeTransactionError,
} from './errors.ts';
import type {
  EdgeMove,
  IdNamed,
  NamedId,
  NodeStore,
  NodeUpdate,
  OwnerRelease,
  PathNode,
  ReleasedOwner,
  StorageDelete,
  StoredPath,
  StoreNodeQuery,
  TierMove,
  Transaction,
} from './node-store.ts';
import type { MovedToTier, MoveToTierOptions, NodeVFS } from './node-vfs.ts';
import { TierMoves } from './tier-moves.ts';
import type { Node, NodeAttrs, NodeChild, NodeId, NodePath, NodeProps, NodeType } from './node.ts';
import {
  type AggregateBucket,
  type AttrCondition,
  type AttrRef,
  attrRefPaths,
  compareAggregateKeys,
  compareText,
  type FindLinksOptions,
  isColumnGroup,
  type LinkEntry,
  mergeBuckets,
  mergePositionGrids,
  type NodeAggregateQuery,
  type NodeQuery,
  type NodeQueryEntry,
  type ParentLink,
  type PositionCell,
  type PositionGridQuery,
  type ResolvedPath,
  validateAggregateExtras,
  validatePositionGrid,
} from './query.ts';
import {
  ChildCountOptions,
  ChildrenOptions,
  CopyOptions,
  DeviceSink,
  EventSubscription,
  EventSubscriptionFilter,
  EventSubscriptionHandler,
  Mount,
  NodeAttrsUpdate,
  NodeChange,
  NodeChildEntry,
  NodeEntry,
  NodeEvent,
  NodeEventType,
  NodePropsCreate,
  NodePropsUpdate,
  NodeReference,
  NodeResolveOptions,
  NodeTreeSpec,
  RenamedNode,
  RenameManyOptions,
  RenameMove,
  TreeEntry,
  UnlinkTarget,
  UnownedFile,
  UpdateManyOptions,
  VfsRegistries,
  vfsRoutingKey,
} from './types.ts';
import type { IndexDecl } from '../lib/contributions/types.ts';
import { type Content, contentChunks } from '../registries/content.ts';

/**
 * An administrator that sees hidden nodes passes every check `verifyAccess` makes, so reachability
 * need not be computed for it. One that does not is judged like anyone, every hidden node aside.
 */
const bypassesAccess = (access: Access): boolean => isAdmin(access) && access.seesHidden === true;

/** A device's endpoint: right under a device in `/dev`. */
const DEVICE_ENDPOINT_RE = /^\/dev\/[^/]+\/[^/.][^/]*$/;

/**
 * How many files a `writeTree` node by node writes at once. A file is a handful of VFS calls, each
 * waiting its turn on an event loop the rest of EiN keeps busy, and several at once share the
 * waiting (ein/core#923).
 */
const WRITE_TREE_CONCURRENCY = 16;

/** Whom a store counts an aggregate for: nobody in particular for an administrator. */
const readerOf = (access: Access): { reader?: Access } => bypassesAccess(access) ? {} : { reader: access };

/** The entries of a listing `access` may read, each as it reads it. */
const readableEntries = <T extends NodeAttrs>(access: Access, listed: NodeChildEntry<T>[]): NodeChildEntry<T>[] =>
  listed.filter((child) => verifyAccess(access, child.node.props, 'r')).map((child) => {
    const node = shownTo(access, child.node);
    return node === child.node ? child : { ...child, node };
  });

/** The list of the attrs a visitor reads that a node of `type` takes from the folder it is put in: a file or a folder, from a folder that has one. */
const listFor = (parent: Node, type: NodeType): unknown =>
  parent.type === NODE_TYPE_DIRECTORY && (type === NODE_TYPE_FILE || type === NODE_TYPE_DIRECTORY) ? parent.attrs[VISITOR_ATTRS_ATTR] : undefined;

/** The top-level attrs that `where` and `refs` read. */
const namesIn = (where: AttrCondition[] = [], refs: AttrRef[] = []): string[] =>
  [...where.map((condition) => condition.ref), ...refs].flatMap(attrRefPaths).map(([name]) => name);

/**
 * `query`, which reads the attrs `names`, as a store that only counts is asked it for `access`, in parts
 * whose counts add up: for a visitor without the nodes that keep attrs from it, whose counts would
 * tell them, and for one that reads as an account also those of them the account reads by itself.
 */
const withoutKept = <Q extends { where?: AttrCondition[] }>(access: Access, query: Q, names: string[]): { access: Access; query: Q }[] => {
  if (!asksWithheld(access, names)) return [{ access, query }];
  const listing = (op: 'missing' | 'exists'): Q => ({ ...query, where: [...query.where ?? [], { ref: VISITOR_ATTRS_ATTR, op }] });
  return [{ access, query: listing('missing') }, ...(readsAsAccount(access) ? [{ access: withoutLinkGrant(access), query: listing('exists') }] : [])];
};

/** Cycle guard for walking up the hierarchy. */
const MAX_PATH_DEPTH = 64;

const logger = createLogger('vfs');

/**
 * Deliveries held back while a copy writes its tree, one per mutation, in order; `copy` runs them
 * once the tree is whole. Shared by every LocalNodeVFS, so a copy into a mounted VFS holds that
 * VFS's events as well.
 */
const heldDeliveries = new AsyncLocalStorage<(() => Promise<void>)[]>();

/** The largest file whose content a start reads before it goes on, when a stop kept that from its node. */
const BOOT_READ_MAX = 64 * 1024 * 1024;

/** Softlinks followed in one path walk at most; a path that leads through more is refused as a loop. */
const MAX_SOFTLINK_DEPTH = 40;

/** A softlink met on a walk: where it is (`dir`, `name`), whose it is, what it holds, and the walk left after it. */
type SoftlinkStep = { target: string; dir: NodePath; name: string; owner: UserId; rest: string[] };

/**
 * Thrown by a mounted VFS that meets a softlink: its target names a path in the global namespace,
 * which only the outermost VFS knows. Each VFS it passes on the way up rebases `dir` on its mount
 * point, so the one that is not mounted resolves the target as the caller's root sees it. That one
 * alone counts the links followed: a mounted VFS starts a walk of its own for each.
 */
class SoftlinkRedirect extends Error {
  constructor(public step: SoftlinkStep) {
    super(`softlink to ${step.target} left unresolved inside a mount`);
    this.name = 'SoftlinkRedirect';
  }
}

/**
 * Nodes written per transaction by the batched writes, `updateMany` and a recursive unlink. Large
 * enough that a big subtree is not thousands of round trips, small enough that the locks and row
 * locks a batch holds are never interesting to anyone else.
 */
const WRITE_BATCH = 128;

/** Moves between two stores under way at once: one writes its copy, and the disk is asked to take those of the others. */
const MOVES_AT_ONCE = 32;

/** Passes in a row a recursive unlink makes while the tree moves under all it reads. */
const STALLED_PASSES = 5;

/** Times a recursive unlink empties a node again when children arrive before its last edge goes. */
const REFILLED_PASSES = 5;

/** Directories `childrenMany` lists per store read: a bound on the rows one read returns. */
const LIST_BATCH = 256;

/**
 * Storage deletes a batched unlink has in flight at once. Each is a few filesystem calls that wait
 * on the disk or a pooled connection, so one at a time a batch of files costs a round trip per file;
 * the bound leaves the pool to everyone else.
 */
const STORAGE_DELETES = 8;

/** The writes that change a node's parents: a position's owners follow them. */
const PARENT_OPS: ReadonlySet<AuditOp> = new Set(['create', 'move', 'link', 'unlink']);

/** Positions `recordUnowned` gives owners per round. */
const OWNERS_BATCH = 5000;

/** A deleted node's registry storage: its id in `reg`, and the routing opts the registry takes. */
type StorageRemoval = { reg: NonNullable<VfsRegistries[keyof VfsRegistries]>; id: string; type: NodeType; opts?: NodeAttrs };

/**
 * How far `query`'s request to a store grows while access keeps refusing what it reads. The
 * request is never below twice the rows still wanted, so a large `limit` asks for more at once.
 */
const QUERY_BATCH_MAX = 1000;

/** What the id of a node looks like: anything else in the files' folder is not EiN's. */
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/** How many stored files `unownedFiles` asks the store about at once. */
const UNOWNED_BATCH = 1000;

/** How many nodes' storage `statMany` asks about at once. */
const STAT_BATCH = 64;

/**
 * Softlinks one chunk of `renameMany` re-points at most, all in its one transaction. More means a
 * move of a tree half the archive points into, which is refused rather than held in one write.
 */
const RELINK_LIMIT = 100_000;

/**
 * Relative softlinks `findLinks` reads at most, every one of them each time, as none is found by
 * its target. They are made by hand (`ln -s ../photo.jpg`); an archive holds a few dozen.
 */
const RELATIVE_LINK_LIMIT = 10_000;

// Node types whose byte content is streamed on copy
const CONTENT_COPY_TYPES = new Set<NodeType>(['file', 'embedding']);

/**
 * The folder a move goes to, of its two parents as resolved: `from` itself when both have its path.
 * They are not resolved at one moment, so another folder may have been put there in between, and a
 * move to that one would be recorded as a rename in place. The path is compared, not what the caller
 * wrote, as a softlink leads to a folder under another name.
 */
const sameFolder = (from: NodeEntry, to: NodeEntry): NodeEntry => from.vfs === to.vfs && from.vfsAbsPath === to.vfsAbsPath ? from : to;

/** A `renameMany` move with both parents resolved; `from` and `to` are in the caller's paths, which are what a softlink names. */
type PlannedMove = {
  index: number;
  fromParent: NodeEntry;
  fromName: string;
  toParent: NodeEntry;
  toName: string;
  from: NodePath;
  to: NodePath;
  guard?: (node: Node) => void;
  /** A link renamed with the node it leads to (`renameLinks`): no move the caller asked for, so it has no result. */
  ofLink?: true;
};

/**
 * Whether two moves between stores can be under way at once: from one store to one other, with neither's
 * source nor destination at or under the other's, and not one source by two paths.
 */
const isApart = (a: PlannedMove, b: PlannedMove): boolean => {
  const isOver = (one: NodePath, other: NodePath) => isPathWithin(one, other) || isPathWithin(other, one);
  const ends = ({ fromParent, fromName, toParent, toName }: PlannedMove) => [join(fromParent.vfsAbsPath, fromName), join(toParent.vfsAbsPath, toName)];
  const [[fromA, toA], [fromB, toB]] = [ends(a), ends(b)];
  const isOneSource = a.fromParent.id === b.fromParent.id && a.fromName === b.fromName;
  return a.fromParent.vfs === b.fromParent.vfs && a.toParent.vfs === b.toParent.vfs && !isOneSource && !isOver(fromA, fromB) && !isOver(toA, toB);
};

/** A planned move as its chunk read it before locking: the node at the source, and the one its destination name holds. */
type ReadMove = PlannedMove & { childId: NodeId; takenId?: NodeId };

/** A move its chunk's checks passed, with the nodes they read under the locks. */
type AcceptedMove<T extends NodeAttrs> = ReadMove & { node: Node<T>; oldParent: Node; newParent: Node; replaces?: NodeId };

/**
 * A chunk of moves read before its transaction: the moves still to make, the nodes they touch —
 * parents, the moved nodes and those their destination names hold — and the links to re-point,
 * among them `peerIds`, the other halves of the relation links it moves.
 * The two sets of ids are its lock set.
 */
type MovePlan = { moves: ReadMove[]; nodeIds: NodeId[]; linkIds: Set<NodeId>; peerIds: NodeId[] };

/** An `unlinkMany` edge with its parent resolved; `path` is in the caller's paths. */
type PlannedUnlink = { index: number; parent: NodeEntry; name: string; path: NodePath };

/** A link a chunk re-points: the link as read, its change, and the move its target follows, if it is not `peerLink` alone that changes. */
type Relink = { link: Node; move?: PlannedMove; change: NodeUpdate };

/** The links to a chunk's moves changed between reading them and taking the locks: the lock set is stale. */
class LinksChangedError extends NodeInvalidOperationError {
  constructor() {
    super('the links to the moved paths changed during the move');
  }
}

/**
 * A node would lose its last link while it still has children. Under a recursive unlink they
 * arrived after its subtree was emptied, as a pipeline attaches a profile when membership changes.
 */
class NodeNotEmptyError extends NodeInvalidOperationError {
  constructor(path: NodePath) {
    super(`cannot unlink '${path}': node has children (use recursive)`);
  }
}

/** The key of the edge `name` under `parentId`. */
const edgeKey = (parentId: NodeId, name: string): string => `${parentId}\0${name}`;

/**
 * Where a path at or under one of `moves`' sources is once they are made: the longest source it
 * lies under wins, so a move nested in another moved tree is followed. Undefined for a path no
 * move covers, a relative one among them. A source named by several moves is the first one's.
 */
const movedPath = <M extends { from: NodePath; to: NodePath }>(moves: M[]): (path: NodePath) => { path: NodePath; move: M } | undefined => {
  const bySource = new Map<NodePath, M>();
  for (const move of moves) {
    if (!bySource.has(move.from)) bySource.set(move.from, move);
  }
  return (path) => {
    if (!path.startsWith('/')) return undefined;
    for (let at = path; at.length > 1; at = at.slice(0, at.lastIndexOf('/'))) {
      const move = bySource.get(at);
      if (move) return { path: move.to + path.slice(at.length), move };
    }
    return undefined;
  };
};

/** Assert every name in `specs`, at every depth, before any of it is written. */
const assertSpecNames = (specs: NodeTreeSpec<NodeAttrs>[]): void => {
  for (const spec of specs) {
    assertEntryName(spec.name);
    if (spec.children) assertSpecNames(spec.children);
  }
};

/** Where the root of the store a move is in stands in the caller's paths, which `from` is one of: `''` for the root itself. */
const rootOf = (move: PlannedMove): NodePath => move.from.slice(0, move.from.length - join(move.fromParent.vfsAbsPath, move.fromName).length);

/**
 * What a file holds now, to be recorded on its node: `head`, its first bytes, or `mimetype`, read from them,
 * tells its type. Or why that could not be read.
 */
type FileContent = { size: number; sha256: string | null; head?: Uint8Array; mimetype?: string } | { error: unknown };

/** A node a copy will write, with its children, read before the copy writes anything. */
type CopyPlan = { node: Node; sourcePath: NodePath; name: string; children: CopyPlan[] };

/** A node a copy has created: its source, the copy as last written, and its path in the destination VFS. */
type CopyWritten = { source: Node; copy: Node; path: NodePath };

/**
 * A mutation in flight: the transaction it runs in, and the way it announces
 * what it did.
 *
 * Every store read and write inside a mutation goes through `tx`, and every
 * event it produces goes through `emit`. `emit` is deliberately synchronous and
 * returns nothing — it queues the event, and `withTransaction` delivers the
 * queue after the commit. There is no way to reach a subscriber from inside a
 * mutation, which is the point: see `deliverEvents`.
 *
 * `audit` is its counterpart for the audit trail, and the opposite in timing:
 * `withTransaction` writes the queued records inside the transaction, just
 * before the commit, so a change and its record commit or vanish together.
 */
type Mutation = {
  tx: Transaction;
  audit(access: Access, input: AuditInput): void;
  emit<T extends NodeAttrs = NodeAttrs>(
    type: NodeEventType,
    path: NodePath,
    node: Node<T>,
    previousNode?: Node<T>,
    uid?: UserId,
    fromPath?: NodePath,
    /** Tell those who subscribe here alone, and put nothing on the router. */
    unpublished?: boolean,
  ): void;
  /** Tell that a node was given the further name `path`, or lost it and has others: no event names it. */
  linkChanged(path: NodePath, id: NodeId): void;
  /**
   * Run `work` once the transaction has committed, still under the operation's
   * locks. For registry storage, whose calls take their own pool connection:
   * made inside the transaction, each writer would hold one connection while
   * waiting for a second (ein/core#350).
   */
  afterCommit(work: () => Promise<void>): void;
  /** Run `work` once the transaction is over, committed or not, and what `afterCommit` queued is done: still under the locks, before any event is delivered. */
  atEnd(work: () => void): void;
  /**
   * Run `work` once the locks are gone and the events delivered or held, before the write returns:
   * for what writes other nodes, under locks of its own. It must not throw, as the write is made.
   */
  afterUnlock(work: () => Promise<void>): void;
};

/**
 * Attr names whose value differs between two snapshots of one node. Structural
 * values are compared serialised — attrs are JSON, so that is their identity.
 */
const changedAttrNames = (before: NodeAttrs, after: NodeAttrs): string[] => {
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changed: string[] = [];

  for (const name of names) {
    const a = before[name];
    const b = after[name];
    const same = a === b || (a !== null && b !== null && typeof a === 'object' && typeof b === 'object' && JSON.stringify(a) === JSON.stringify(b));
    if (!same) changed.push(name);
  }

  return changed;
};

/** The props whose change alters who reads a node, which an `updated` event names when they moved. */
const ACCESS_PROPS = ['mode', 'uid', 'gid', 'acl'] as const;

/** Of `ACCESS_PROPS`, those whose value differs between two snapshots of one node. */
export const changedAccessProps = (before: NodeProps, after: NodeProps): string[] =>
  ACCESS_PROPS.filter((name) => JSON.stringify(before[name] ?? null) !== JSON.stringify(after[name] ?? null));

/** What a path walk takes besides the caller's options. */
type WalkOptions = NodeResolveOptions & {
  /** Told the path the walk goes on with, each time it follows a softlink. */
  onFollow?: (path: NodePath) => void;
  /** Told each node the walk reaches, in the VFS holding it, and the names left to walk from there. */
  onReach?: (vfs: LocalNodeVFS, id: NodeId, rest: string[]) => void;
};

type LocalNodeVfsOptions = {
  /**
   * Subtrees, in this VFS's own paths, whose writes leave no audit record: machine state such as
   * `/var`, where a crawl's pipeline bookkeeping would otherwise be most of the trail. A move is
   * recorded unless both its ends lie inside.
   */
  unaudited?: readonly NodePath[];
};

export class LocalNodeVFS implements NodeVFS {
  private mountpoints: Mount[] = [];
  private eventEmitter = new VfsEventEmitter(
    (access, event) => this.eventHeardBy(access, event),
    (access, path) => this.walkPath(access, path),
  );
  private mountSubscriptions: Map<NodeVFS, EventSubscription> = new Map();
  private lockManager = new IdLockManager();
  /** Held over each `rewrite` and `replace`, by node id. Not `lockManager`'s: what a rewrite runs may write nodes, this one too. */
  private rewriteLocks = new IdLockManager();
  /** By node id, the changes of files' content under way. */
  private contentChanges = new ContentChanges();
  /** The moves of files' bytes to another storage tier under way. */
  private tierMoves = new TierMoves();
  /** Mounted into another VFS, which publishes this one's events under their absolute paths. */
  private mounted = false;
  /** While mounted in a LocalNodeVFS, passes it the names hard links gave and lost here. */
  private relayChangedLinks?: (links: ChangedLink[]) => Promise<void>;
  /** Writes under way, each settled once its after-commit work is done; `dispose` waits for them. */
  private inFlight = new Set<Promise<unknown>>();
  /** Set by `dispose`: no write starts after it. */
  private closed = false;
  /** Where writes to devices and controls go (`setDeviceSink`); a mount made later is given it too. */
  private deviceSink?: DeviceSink;

  constructor(
    private store: NodeStore,
    private routerManager: RouterManagerIf,
    /** Owned by this VFS: `initialize` starts them and `dispose` stops them. */
    private regs: VfsRegistries,
    private options: LocalNodeVfsOptions = {},
  ) {}

  /**
   * Give writes to devices and controls to `sink`: core's device manager, made after the VFS it
   * reads through. Every VFS mounted here, now or later, is given it too, since the one that holds
   * a device's node is the one its write is opened on.
   */
  setDeviceSink(sink: DeviceSink): void {
    this.deviceSink = sink;
    for (const mount of this.mountpoints) {
      if (mount.vfs instanceof LocalNodeVFS) mount.vfs.setDeviceSink(sink);
    }
  }

  // ===== Locking and Transaction Helpers =====

  /**
   * Execute an operation with per-node locking and transaction support.
   *
   * The full lock set is taken up front in sorted order and the transaction is
   * opened only once every lock is held — never the other way round, or a
   * caller would sit on a pool connection while waiting for a mutex. Both are
   * released when the operation returns, so no caller ever holds a lock or a
   * transaction while starting another one.
   *
   * Events the operation produces are buffered on the `Mutation` and delivered
   * here — after the commit, after every lock is gone, and only if the
   * operation succeeded. Work queued with `afterCommit` runs between the two:
   * after the commit, before the locks go. Work queued with `afterUnlock` comes last.
   *
   * A write is refused once `dispose` has begun, and `dispose` waits for those
   * already under way: a commit whose after-commit work finds the registries
   * stopped leaves their storage behind with no node (ein/core#917).
   */
  private withTransaction<T>(
    nodeIds: string[],
    operation: (mut: Mutation) => Promise<T>,
  ): Promise<T> {
    if (this.closed) return Promise.reject(new NodeTransactionError('the vfs is shut down'));
    const running = this.runTransaction(nodeIds, operation);
    const settled = running.then(() => {}, () => {});
    this.inFlight.add(settled);
    settled.then(() => this.inFlight.delete(settled));
    return running;
  }

  private async runTransaction<T>(
    nodeIds: string[],
    operation: (mut: Mutation) => Promise<T>,
  ): Promise<T> {
    const events: NodeEvent[] = [];
    /** The containers this write has announced a change of membership for, by event type and path. */
    const containers = new Set<string>();

    const emit: Mutation['emit'] = (type, path, node, previousNode, uid, fromPath, unpublished) => {
      // A container's membership changing is one fact, however many children the write moved.
      if (type === 'child-attached' || type === 'child-detached') {
        const key = `${type} ${path}`;
        if (containers.has(key)) return;
        containers.add(key);
      }
      events.push({
        id: ulid(),
        type,
        path,
        node,
        previousNode,
        ...(fromPath !== undefined ? { fromPath } : {}),
        ...(unpublished ? { unpublished } : {}),
        timestamp: Date.now(),
        uid: uid ?? 0,
      });
    };

    const changedLinks: ChangedLink[] = [];
    const linkChanged: Mutation['linkChanged'] = (path, id) => {
      changedLinks.push({ path, id });
    };

    // Whether a write leaves a trail is the store's call: pg always keeps one,
    // the memory store only when asked (tests), the rest never. Paths are this
    // VFS's own — relative to its mount point; `audit` rebases them on read.
    const records: AuditRecord[] = [];
    /** Positions this write gave other parents, whose owners are recorded once it commits. */
    const placed = new Set<NodeId>();
    const audit: Mutation['audit'] = (access, input) => {
      // Every change of a node's parents is audited, whether or not the store keeps the trail.
      if (input.node.type === NODE_TYPE_POSITION && PARENT_OPS.has(input.op)) placed.add(input.node.id);
      if (!this.store.auditing || EPHEMERAL_NODE_TYPES.has(input.node.type) || this.unaudited(input)) return;
      const record = auditRecord(access, input);
      if (record) records.push(record);
    };

    const committed: (() => Promise<void>)[] = [];
    const afterCommit: Mutation['afterCommit'] = (work) => {
      committed.push(work);
    };
    const ended: (() => void)[] = [];
    const atEnd: Mutation['atEnd'] = (work) => {
      ended.push(work);
    };
    const unlocked: (() => Promise<void>)[] = [];
    const afterUnlock: Mutation['afterUnlock'] = (work) => {
      unlocked.push(work);
    };

    const result = await this.lockManager.withLocks(nodeIds, async () => {
      const tx = await this.store.beginTransaction();
      try {
        let result: T;
        try {
          result = await operation({ tx, emit, linkChanged, audit, afterCommit, atEnd, afterUnlock });
          if (records.length > 0) await this.store.appendAudit!(records, tx);
          await tx.commit();
        } catch (error) {
          await tx.rollback();
          throw error;
        }

        for (const work of committed) await work();
        if (placed.size > 0) await this.recordOwners([...placed]);

        return result;
      } finally {
        for (const work of ended) work();
      }
    });

    // An event names the record its node's write left, so whatever the event sets off can point
    // back at that write. The parent an event like `child-attached` names left no record of its own.
    if (records.length > 0) {
      const recordIds = new Map(records.map((r) => [r.nodeId, r.id]));
      for (const event of events) {
        const auditId = recordIds.get(event.node.id);
        if (auditId) event.auditId = auditId;
      }
    }

    await this.deliverEvents(events, changedLinks);
    for (const work of unlocked) await work();

    return result;
  }

  /** Whether a write lies wholly inside the subtrees `options.unaudited` names. */
  private unaudited({ path, fromPath }: AuditInput): boolean {
    const prefixes = this.options.unaudited ?? [];
    const inside = (p: NodePath) => prefixes.some((prefix) => isPathWithin(p, prefix));
    return inside(path) && (fromPath === undefined || inside(fromPath));
  }

  /** Declare one node's write to its transaction; see `Transaction.declareWrite`. */
  private declareWrite(mut: Mutation, type: NodeType): void {
    mut.tx.declareWrite?.(EPHEMERAL_NODE_TYPES.has(type) ? 'ephemeral' : 'durable');
  }

  // ===== Event Emission =====

  /** Put one event on the queues. Nothing here may throw — see `deliverEvents`. */
  private async publish(event: NodeEvent): Promise<void> {
    if (event.unpublished) return;
    const changedProps = event.previousNode ? changedAccessProps(event.previousNode.props, event.node.props) : [];

    // Published on `system.vfs.<nodeType>.<eventType>`, granular enough that a
    // consumer binds only the handful it can act on and never pays to store,
    // read, parse and ack the rest — a tty update per line a command prints
    // would otherwise reach every queue. Bindings may be patterns
    // (`system.vfs.file.*`), but `system.vfs.#` puts a consumer back on all of it.
    //
    // In-process subscribers (`subscribe`) get every event regardless, filtered
    // by their EventSubscriptionFilter.
    try {
      await this.routerManager.publish(
        vfsRoutingKey(event.node.type, event.type),
        {
          id: event.id,
          type: event.type,
          path: event.path,
          nodeId: event.node.id,
          nodeType: event.node.type,
          timestamp: event.timestamp,
          uid: event.uid,
          ...(event.auditId ? { auditId: event.auditId } : {}),
          // What a consumer cannot recover by reading the node fresh.
          // Which attrs an `updated` event changed, by name, and which of the props that say who
          // reads the node (a node made private, say), when any did.
          ...(event.previousNode ? { changedAttrs: changedAttrNames(event.previousNode.attrs, event.node.attrs) } : {}),
          ...(changedProps.length > 0 ? { changedProps } : {}),
          // What a deleted node was: by the time a consumer reads, it is gone.
          ...(event.type === 'deleted' ? { attrs: event.node.attrs } : {}),
          // Where a moved node came from, which its new path no longer says.
          ...(event.fromPath !== undefined ? { fromPath: event.fromPath } : {}),
        },
      );
    } catch (error) {
      logger.error('event publish failed', { error, type: event.type, path: event.path });
    }
  }

  /**
   * Deliver a mutation's events, once it owns nothing anyone else can want.
   *
   * Handlers are awaited, so a caller sees its own event delivered before its
   * write returns — but they run outside the transaction and outside the lock
   * set, which is what makes it safe for one to touch the VFS. A handler run
   * inside would deadlock on any lock the write still holds, and neither
   * postgres (it sees a transaction waiting on a JS promise) nor the mutex (it
   * sees no transaction) could break that cycle.
   *
   * Nothing here may throw: the mutation is already committed, so a failure to
   * announce it cannot be reported as a failure to perform it.
   *
   * @param changedLinks The names `Mutation.linkChanged` was told of.
   */
  private async deliverEvents(events: NodeEvent[], changedLinks: ChangedLink[]): Promise<void> {
    const held = heldDeliveries.getStore();
    if (held) {
      held.push(() => this.deliverEvents(events, changedLinks));
      return;
    }

    for (const event of events) {
      // A mounted VFS knows its paths only relative to its mount point: a write
      // under /tmp would reach every queue consumer as /x instead of /tmp/x, and
      // resolve to nothing. The outermost VFS publishes it instead, from the
      // mount subscription, with the path rewritten (see `mount`).
      if (!this.mounted) await this.publish(event);

      try {
        await this.eventEmitter.emit(event);
      } catch (error) {
        logger.error('event delivery failed', { error, type: event.type, path: event.path });
      }
    }

    if (changedLinks.length > 0) await this.deliverChangedLinks(changedLinks);
  }

  /** Have the subscriptions whose path passes one of `links` followed again, here and in the VFS this one is mounted in. */
  private async deliverChangedLinks(links: ChangedLink[]): Promise<void> {
    try {
      await this.eventEmitter.linksChanged(links);
    } catch (error) {
      logger.error('changed links not delivered', { error, links });
    }
    await this.relayChangedLinks?.(links);
  }

  // ===== Identity (delegated to backend) =====

  get name(): string {
    return this.store.name;
  }

  get type() {
    return this.store.type;
  }

  get source(): string | undefined {
    return this.store.source;
  }

  get rootId(): NodeId {
    return this.store.rootId;
  }

  get supportsMount(): boolean {
    return this.store.supportsMount;
  }

  // ===== Lifecycle =====

  async initialize(): Promise<void> {
    await this.store.initialize();

    for (const reg of Object.values(this.regs)) {
      await reg.init();
    }

    await this.finishStorageDeletes();
    await this.finishTierMoves();
    await this.describeFinished();
    await this.recordUnowned();
  }

  /**
   * Record on the nodes of files whose new content a stop kept from getting in place, and `init`
   * put there, or whose new content was in place and not recorded, what that content is: a GET takes its length and its ETag from the node, and what is
   * made of the content, such as a picture's thumbnails, is made again on the event. A failure is
   * logged, not thrown, and the next `initialize` tries again; so it does when the process ends
   * while the event is still held for the boot. A large file is read after the boot, which would wait for it.
   */
  private async describeFinished(): Promise<void> {
    const reg = this.regs.file;
    if (!reg || this.store.pathAddressed || !this.store.updateNode) return;
    for (const id of reg.finished?.() ?? []) {
      try {
        const settle = async () => await reg.settleFinished?.(id);
        const { size } = await reg.stat(id).catch(() => ({ size: 0 }));
        if (size <= BOOT_READ_MAX) {
          if (await this.describeStored(reg, id as NodeId)) await this.routerManager.onRelease(settle);
          continue;
        }
        await this.routerManager.onRelease(async () => {
          const change = this.beginChange(id as NodeId);
          let isTold = false;
          try {
            // Read without holding up who writes the file, and then left to them: the note stays for the next start
            isTold = await this.describeStored(reg, id as NodeId, async (record) => {
              let isDone = false;
              await this.recordChange(change, async () => {
                if (change.shared) return false;
                await record();
                return isDone = true;
              });
              return isDone;
            });
          } finally {
            await change.end(true);
          }
          if (isTold) await settle();
        });
      } catch (error) {
        logger.error('new content of a file not recorded on its node', { error, id });
      }
    }
  }

  /**
   * Record on the node `id` what its file holds, one in a trash too. When the node says it already, an
   * earlier start may have ended before its event was heard, which is sent again, naming the same attrs
   * as changed. A node that is gone has nothing to record.
   * `recording` runs what writes on the node, once the file is read, and says whether it did.
   * @returns whether that is done; not for a file without a node here, which may be another store's in the same folder
   */
  private async describeStored(
    reg: FileRegistryIf,
    id: NodeId,
    recording: (record: () => Promise<void>) => Promise<boolean> = (record) => record().then(() => true),
  ): Promise<boolean> {
    const node = await this.store.getNode<FileAttrs>(id).catch((error) => {
      if (error instanceof NodeNotFoundError) return undefined;
      throw error;
    });
    const entry = node && await this.entryOf(id);
    if (!node || !entry) return !await reg.exists(id);

    const opts = await this.contentOpts(node);
    // Where the node is read, it may have been given other content since, which is what it tells of
    const isNodes = (stat: FileStat) => stat.size === node.attrs.size;
    const there = await reg.stat(id, opts).then((stat) => isNodes(stat) ? reg.statX(id, opts) : undefined).catch(() => undefined);
    const isKnown = there !== undefined && isNodes(there) && there.sha256 === (node.attrs.sha256 ?? there.sha256);
    const { size, sha256, mimetype } = isKnown ? there : await (reg.statFinished?.(id, opts) ?? reg.statX(id, opts));

    if (node.attrs.size === size && node.attrs.sha256 === sha256) {
      const { size: _size, sha256: _sha256, writtenAt: _writtenAt, ...before } = node.attrs;
      return await recording(() =>
        this.withTransaction([id], (mut) => {
          mut.emit('updated', entry.vfsAbsPath, node, { ...node, attrs: before }, ADMIN_ACCESS.uid);
          return Promise.resolve();
        })
      );
    }

    const attrs = this.contentAttrs(node, size, sha256);
    if (isUntypedMimetype(node.attrs.mimetype)) attrs.mimetype = mimetype;
    return await recording(async () => void await this.update(ADMIN_ACCESS, entry, { attrs }));
  }

  /**
   * What a write leaves on the file `node`: its content's size and hash, null when that is not known, and
   * `writtenAt`, when the content last changed, which `modtime` cannot say: it moves on every attr update
   * too. A file that has content again is no longer lost.
   */
  private contentAttrs(node: Node, size: number, sha256: string | null): NodeAttrsUpdate {
    const lost = size > 0 && (node.attrs as FileAttrs).lostAt !== undefined;
    return { size, sha256, writtenAt: new Date().toISOString(), ...(lost ? { lostAt: null, lostSize: null } : {}) };
  }

  /** An entry of the node `id` of this store, wherever it is, outside a trash if there is one; undefined for a node that is gone. */
  private async entryOf(id: NodeId): Promise<NodeEntry | undefined> {
    if (!await this.store.exists(id)) return undefined;
    const entries = await this.walkId(ADMIN_ACCESS, id);
    return entries.find(({ vfsAbsPath }) => !isTrashPath(vfsAbsPath)) ?? entries[0];
  }

  /**
   * Record the owners of the positions that have none recorded: those stored before the registry
   * kept them, or whose write was cut off before `recordOwners` ran. A failure is logged, not
   * thrown: the searches without a filter do not need them, and the next `initialize` tries again.
   */
  private async recordUnowned(): Promise<void> {
    const reg = this.regs.position;
    if (!reg) return;

    let recorded = 0;
    try {
      for (let ids = await reg.unowned(OWNERS_BATCH); ids.length > 0; ids = await reg.unowned(OWNERS_BATCH)) {
        await reg.setOwners(await this.ownerTypesOf(ids));
        recorded += ids.length;
      }
    } catch (error) {
      logger.error('position owners not recorded', { error, recorded });
      return;
    }
    if (recorded > 0) logger.info('recorded the owners of positions', { count: recorded });
  }

  /**
   * Record in the position registry the types of the nodes each of `ids` is a child of, which its
   * searches filter on. Nothing here throws: it follows a committed write.
   */
  private async recordOwners(ids: NodeId[]): Promise<void> {
    if (!this.regs.position) return;
    try {
      await this.regs.position.setOwners(await this.ownerTypesOf(ids));
    } catch (error) {
      logger.error('position owners not recorded', { error, count: ids.length });
    }
  }

  /** The types of the parents of each of `ids`; an id with none, or no longer stored, has an empty list. */
  private async ownerTypesOf(ids: NodeId[]): Promise<Map<NodeId, string[]>> {
    const links = await this.parentLinksOf(ids);
    const parents = await this.readNodes([...new Set([...links.values()].flat().map((link) => link.parentId))]);
    return new Map(ids.map((id) => [id, [...new Set((links.get(id) ?? []).flatMap((link) => parents.get(link.parentId)?.type ?? []))]]));
  }

  /**
   * Remove the storage of deletes that committed in an earlier process, which was killed before
   * it removed it (see `deleteStorage`). No write has started yet, so every record is one that
   * process left. Without the routing opts, a registry looks for the storage wherever it may be.
   */
  private async finishStorageDeletes(): Promise<void> {
    if (!this.recordsStorageDeletes) return;

    const pending = await this.store.pendingStorageDeletes!();
    if (pending.length === 0) return;

    const storage: StorageRemoval[] = [];
    const unregistered: NodeId[] = [];
    for (const { id, type } of pending) {
      const reg = this.regs[type as keyof VfsRegistries];
      if (reg) storage.push({ reg, id, type });
      else unregistered.push(id);
    }

    logger.info('removing storage left by deletes', { count: storage.length });
    await this.store.clearStorageDeletes!(unregistered);
    await this.removeStorage(storage, true);
  }

  /** Whether the store records storage deletes; a path-addressed store's registry ids are paths, reused. */
  private get recordsStorageDeletes(): boolean {
    return !this.store.pathAddressed && this.store.recordStorageDeletes !== undefined;
  }

  /**
   * Remove deleted nodes' storage once their delete commits: a rolled-back delete keeps it. The
   * store records each in the delete's own transaction and drops the record once the storage is
   * gone, so storage a process killed in between leaves behind is removed at the next
   * `initialize` instead of outliving its node (ein/core#921).
   */
  private async deleteStorage(mut: Mutation, storage: StorageRemoval[]): Promise<void> {
    if (storage.length === 0) return;

    const recorded = this.recordsStorageDeletes;
    if (recorded) {
      await this.store.recordStorageDeletes!(storage.map(({ id, type }): StorageDelete => ({ id: id as NodeId, type })), mut.tx);
    }
    mut.afterCommit(() => this.removeStorage(storage, recorded));
  }

  /**
   * Remove storage, `STORAGE_DELETES` at a time, then with `recorded` drop the records of what is
   * gone. A failed removal is logged and its record kept, for the next `initialize` to retry.
   * Nothing here throws: the delete it follows has committed.
   */
  private async removeStorage(storage: StorageRemoval[], recorded: boolean): Promise<void> {
    const removed: NodeId[] = [];
    let next = 0;
    const worker = async () => {
      while (next < storage.length) {
        const { reg, id, type, opts } = storage[next++];
        try {
          await reg.delete(id, opts as any);
          removed.push(id as NodeId);
        } catch (error) {
          if (error instanceof NodeNotSupportedError) removed.push(id as NodeId);
          else logger.error('resource delete failed', { error, id, type });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(STORAGE_DELETES, storage.length) }, worker));

    if (!recorded || removed.length === 0) return;
    try {
      await this.store.clearStorageDeletes!(removed);
    } catch (error) {
      logger.error('storage delete records not cleared', { error, count: removed.length });
    }
  }

  async dispose(): Promise<void> {
    this.closed = true;
    while (this.inFlight.size > 0) await Promise.all(this.inFlight);

    for (const [_vfs, sub] of this.mountSubscriptions) {
      await sub.unsubscribe();
    }
    this.mountSubscriptions.clear();

    this.eventEmitter.clear();

    // Mounts first, then this VFS's own registries and store.
    for (const mount of this.mountpoints) {
      await mount.vfs.dispose();
    }
    this.mountpoints = [];

    for (const reg of Object.values(this.regs)) {
      await reg.dispose();
    }

    await this.store.dispose();
  }

  async isHealthy(): Promise<boolean> {
    return await this.store.isHealthy();
  }

  // ===== Mount Management =====

  /**
   * Throw if the resolved entry lives inside a read-only mount, of this vfs or of one mounted in it,
   * at any depth: an installation's `/` is itself a mount, and holds the others. No-op for local
   * targets (entry.vfs === this) and for targets under writable mounts.
   */
  private assertMountWritable(entry: NodeEntry): void {
    let mount = this.mountHolding(entry.vfs);
    while (mount) {
      if (mount.options?.readonly) throw new NodeReadonlyError(entry.absPath);
      if (mount.vfs === entry.vfs || !(mount.vfs instanceof LocalNodeVFS)) return;
      mount = mount.vfs.mountHolding(entry.vfs);
    }
  }

  async mount(
    access: Access,
    path: NodePath,
    vfs: NodeVFS,
    opts?: Mount['options'] & {
      opts?: NodeResolveOptions;
    },
  ): Promise<void> {
    if (!this.supportsMount) {
      throw new Error(`Mount is not supported by ${this.name}`);
    }

    const normalizedPath = this.normalizePath(path);
    const entry = await this.resolvePath(access, normalizedPath, opts?.opts);

    if (!entry) {
      throw new NodeNotFoundError(normalizedPath);
    }

    this.assertMountWritable(entry);

    if (entry.vfs === this) {
      // Check write access to the mount point
      const node = await this.entryNode(entry);

      assertAccess(access, node, 'w');
      await vfs.initialize();

      if (!await vfs.isHealthy()) {
        throw new NodeBackendUnhealthyError(vfs.name);
      }

      const mountPoint: Mount = {
        point: entry,
        vfs,
        mounted: {
          uid: access.uid,
          timestamp: Date.now(),
        },
        options: {
          readonly: opts?.readonly,
          publish: opts?.publish,
        },
      };

      this.mountpoints.push(mountPoint);
      if (this.deviceSink && vfs instanceof LocalNodeVFS) vfs.setDeviceSink(this.deviceSink);

      // Subscribe to the mounted VFS for event propagation. The mounted VFS
      // stops publishing its own events, so this is where they reach the
      // queues — with the path it could not know. Nested mounts forward inward
      // to outward until the outermost VFS, the only one not mounted, publishes.
      //
      // Subscribed as admin, not as whoever mounted it: this relay is not a
      // reader. Each subscriber on this side is still filtered by its own access
      // when the event is re-emitted, and the queues never were.
      vfs.setMounted?.(true);
      if (vfs.subscribe) {
        const mountPath = entry.absPath || normalizedPath;
        const subscription = await vfs.subscribe(() => ADMIN_ACCESS, async (event) => {
          const rewrittenEvent: NodeEvent = {
            ...event,
            path: join(mountPath, event.path),
            ...(event.fromPath !== undefined ? { fromPath: join(mountPath, event.fromPath) } : {}),
            // Stays marked through any outer relays, up to the one that publishes
            ...(opts?.publish === false ? { unpublished: true as const } : {}),
          };
          if (!this.mounted) await this.publish(rewrittenEvent);
          try {
            await this.eventEmitter.emit(rewrittenEvent);
          } catch (error) {
            logger.error('event delivery failed', { error, type: rewrittenEvent.type, path: rewrittenEvent.path });
          }
        });
        this.mountSubscriptions.set(vfs, subscription);
        if (vfs instanceof LocalNodeVFS) {
          vfs.relayChangedLinks = (links) => this.deliverChangedLinks(links.map(({ path, id }) => ({ path: join(mountPath, path), id })));
        }
      }

      return;
    }

    return await entry.vfs.mount(access, entry.vfsAbsPath, vfs, opts);
  }

  async unmount(
    access: Access,
    path: NodePath,
    opts?: NodeResolveOptions,
  ): Promise<void> {
    if (!this.supportsMount) {
      throw new Error(`Unmount is not supported by ${this.name}`);
    }

    const normalizedPath = this.normalizePath(path);

    // The mount table first, by the path `mounts` lists: a mount point that a later mount covers
    // (one at `/` covers them all) no longer resolves to this VFS's node.
    const listed = this.mountpoints.find((m) => m.point.vfsAbsPath === normalizedPath);
    if (listed) {
      return await this.detachMount(access, listed);
    }

    const entry = await this.resolvePath(access, normalizedPath, { ...opts, readmount: true });

    this.assertMountWritable(entry);

    if (entry.vfs === this) {
      const mount = this.mountpoints.find((m) => m.point.id === entry.id);

      if (!mount) {
        throw new Error(`No mount at path: ${normalizedPath}`);
      }

      return await this.detachMount(access, mount);
    }

    return await entry.vfs.unmount(access, entry.vfsAbsPath, opts);
  }

  /** Remove one of this VFS's mounts, which needs write access to the node it is mounted on. */
  private async detachMount(access: Access, mount: Mount): Promise<void> {
    const node = await this.entryNode(mount.point);
    assertAccess(access, node, 'w');

    // Unsubscribe from mounted VFS events
    const mountSub = this.mountSubscriptions.get(mount.vfs);
    if (mountSub) {
      await mountSub.unsubscribe();
      this.mountSubscriptions.delete(mount.vfs);
    }
    mount.vfs.setMounted?.(false);
    if (mount.vfs instanceof LocalNodeVFS) mount.vfs.relayChangedLinks = undefined;

    await mount.vfs.dispose();
    this.mountpoints = this.mountpoints.filter((m) => m != mount);
  }

  mounts(access: Access): Mount[] {
    if (!this.supportsMount) {
      return [];
    }

    const allMounts: Mount[] = [];

    for (const mount of this.mountpoints) {
      allMounts.push(mount);

      const nestedMounts = mount.vfs.mounts(access);

      for (const nestedMount of nestedMounts) {
        const mountPath = mount.point.absPath || '/';
        const nestedPath = nestedMount.point.absPath || '/';

        allMounts.push({
          ...nestedMount,
          point: {
            ...nestedMount.point,
            absPath: join(mountPath, nestedPath),
          },
        });
      }
    }

    return allMounts;
  }

  // ===== Work Pools =====

  /**
   * Resolve a `pool` node to the id its registry knows it by, checking access
   * at `level` on the way. Routing mirrors {@link open}: the caller has already
   * delegated to a foreign mount, so the node is ours by the time we get here.
   */
  private async poolTarget(access: Access, entry: NodeEntry, level: AccessLevel): Promise<{ id: string; reg: PoolRegistryIf }> {
    if (level === 'w') {
      this.assertMountWritable(entry);
    }

    const node = await this.entryNode(entry);
    assertAccess(access, node, level);

    if (node.type !== NODE_TYPE_POOL || !this.regs.pool) {
      throw new NodeNotSupportedError(node.type);
    }

    return { id: entry.id, reg: this.regs.pool };
  }

  async poolAdd(access: Access, ref: NodeReference, job: PoolJobInput): Promise<PoolJob> {
    const entry = await this.resolveEntry(access, ref);
    if (entry.vfs !== this) return await entry.vfs.poolAdd(access, entry, job);

    const { id, reg } = await this.poolTarget(access, entry, 'w');
    return await reg.add(id, job);
  }

  async poolClaim(access: Access, ref: NodeReference, req: PoolClaimRequest, signal?: AbortSignal): Promise<PoolJob | null> {
    const entry = await this.resolveEntry(access, ref);
    if (entry.vfs !== this) return await entry.vfs.poolClaim(access, entry, req, signal);

    const { id, reg } = await this.poolTarget(access, entry, 'w');
    return await reg.claim(id, req, signal);
  }

  async poolHeartbeat(access: Access, ref: NodeReference, jobId: PoolJobId, owner: string, leaseMs?: number): Promise<boolean> {
    const entry = await this.resolveEntry(access, ref);
    if (entry.vfs !== this) return await entry.vfs.poolHeartbeat(access, entry, jobId, owner, leaseMs);

    const { id, reg } = await this.poolTarget(access, entry, 'w');
    return await reg.heartbeat(id, jobId, owner, leaseMs);
  }

  async poolComplete(access: Access, ref: NodeReference, jobId: PoolJobId, owner: string, result?: unknown): Promise<PoolJob | null> {
    const entry = await this.resolveEntry(access, ref);
    if (entry.vfs !== this) return await entry.vfs.poolComplete(access, entry, jobId, owner, result);

    const { id, reg } = await this.poolTarget(access, entry, 'w');
    return await reg.complete(id, jobId, owner, result);
  }

  async poolFail(access: Access, ref: NodeReference, jobId: PoolJobId, owner: string, error: string, opts?: PoolFailOptions): Promise<PoolJob | null> {
    const entry = await this.resolveEntry(access, ref);
    if (entry.vfs !== this) return await entry.vfs.poolFail(access, entry, jobId, owner, error, opts);

    const { id, reg } = await this.poolTarget(access, entry, 'w');
    return await reg.fail(id, jobId, owner, error, opts);
  }

  async poolRelease(access: Access, ref: NodeReference, jobId: PoolJobId, owner: string, delayMs?: number): Promise<PoolJob | null> {
    const entry = await this.resolveEntry(access, ref);
    if (entry.vfs !== this) return await entry.vfs.poolRelease(access, entry, jobId, owner, delayMs);

    const { id, reg } = await this.poolTarget(access, entry, 'w');
    return await reg.release(id, jobId, owner, delayMs);
  }

  async poolCancel(access: Access, ref: NodeReference, sel: PoolJobSelector): Promise<number> {
    const entry = await this.resolveEntry(access, ref);
    if (entry.vfs !== this) return await entry.vfs.poolCancel(access, entry, sel);

    const { id, reg } = await this.poolTarget(access, entry, 'w');
    return await reg.cancel(id, sel);
  }

  async poolRetry(access: Access, ref: NodeReference, sel: PoolJobSelector): Promise<number> {
    const entry = await this.resolveEntry(access, ref);
    if (entry.vfs !== this) return await entry.vfs.poolRetry(access, entry, sel);

    const { id, reg } = await this.poolTarget(access, entry, 'w');
    return await reg.retry(id, sel);
  }

  async poolPurge(access: Access, ref: NodeReference, opts?: PoolPurgeOptions): Promise<number> {
    const entry = await this.resolveEntry(access, ref);
    if (entry.vfs !== this) return await entry.vfs.poolPurge(access, entry, opts);

    const { id, reg } = await this.poolTarget(access, entry, 'w');
    return await reg.purge(id, opts);
  }

  async poolJobs(access: Access, ref: NodeReference, filter?: PoolJobFilter): Promise<PoolJob[]> {
    const entry = await this.resolveEntry(access, ref);
    if (entry.vfs !== this) return await entry.vfs.poolJobs(access, entry, filter);

    const { id, reg } = await this.poolTarget(access, entry, 'r');
    return await reg.jobs(id, filter);
  }

  async poolJob(access: Access, ref: NodeReference, jobId: PoolJobId): Promise<PoolJob | null> {
    const entry = await this.resolveEntry(access, ref);
    if (entry.vfs !== this) return await entry.vfs.poolJob(access, entry, jobId);

    const { id, reg } = await this.poolTarget(access, entry, 'r');
    return await reg.get(id, jobId);
  }

  async poolCounts(access: Access, ref: NodeReference): Promise<PoolCounts> {
    const entry = await this.resolveEntry(access, ref);
    if (entry.vfs !== this) return await entry.vfs.poolCounts(access, entry);

    const { id, reg } = await this.poolTarget(access, entry, 'r');
    return await reg.counts(id);
  }

  async poolSweep(access: Access, ref: NodeReference): Promise<PoolSweepResult> {
    const entry = await this.resolveEntry(access, ref);
    if (entry.vfs !== this) return await entry.vfs.poolSweep(access, entry);

    const { id, reg } = await this.poolTarget(access, entry, 'w');
    return await reg.sweep(id);
  }

  // ===== Queue Operations =====

  async queuePeek(access: Access, ref: NodeReference, limit: number): Promise<QueuePeekEntry[]> {
    const entry = await this.resolveEntry(access, ref);
    if (entry.vfs !== this) return await entry.vfs.queuePeek(access, entry, limit);

    const { id, reg } = await this.queueTarget(access, entry, 'r');
    return await reg.peek(id, limit);
  }

  async queueDead(access: Access, ref: NodeReference, limit: number): Promise<QueueDeadEntry[]> {
    const entry = await this.resolveEntry(access, ref);
    if (entry.vfs !== this) return await entry.vfs.queueDead(access, entry, limit);

    const { id, reg } = await this.queueTarget(access, entry, 'r');
    return await reg.deadLetters(id, limit);
  }

  async queueSettleDead(access: Access, ref: NodeReference, action: QueueDeadAction, ids?: QueueEntryId[]): Promise<number> {
    const entry = await this.resolveEntry(access, ref);
    if (entry.vfs !== this) return await entry.vfs.queueSettleDead(access, entry, action, ids);

    const { id, reg } = await this.queueTarget(access, entry, 'w');
    return await reg.settleDead(id, action, ids);
  }

  /** The queue registry and its key for a queue node of this VFS, after checking `level` on it. */
  private async queueTarget(access: Access, entry: NodeEntry, level: AccessLevel): Promise<{ id: string; reg: QueueRegistryIf }> {
    if (level === 'w') {
      this.assertMountWritable(entry);
    }

    const node = await this.entryNode(entry);
    assertAccess(access, node, level);

    if (node.type !== NODE_TYPE_QUEUE || !this.regs.queue) {
      throw new NodeNotSupportedError(node.type);
    }

    // The registry key `open` uses: a filesystem store names resources by path.
    return { id: this.store.pathAddressed ? entry.vfsAbsPath : entry.id, reg: this.regs.queue };
  }

  // ===== Reachability =====
  //
  // A path walk asserts execute on every directory it passes (`resolvePathInternal`). A node
  // found any other way — by id, from an attr query, from a registry — must meet the same rule,
  // or a directory's mode gates nothing: `/home/<user>/staging` is 0700 while the files in it
  // keep 0775, and an index lookup would hand them to anyone. These helpers apply the rule to a
  // batch at once. A node is reachable when at least one of its paths has execute on every
  // ancestor, the root included; a mount point's ancestors are checked in the VFS it sits in
  // (`mountReachable`) and the mounted tree's in its own. A store that keeps reach on its nodes
  // (`NodeStore.reachable`) answers for a whole batch at once; for any other the parents are
  // walked. A path handed back is judged on its own (`pathsIn`): of a node linked twice, one path
  // may be open and the other not.

  /** Access columns for many ids in this store; ids it does not hold are absent. */
  private async ownershipOf(ids: NodeId[]): Promise<Map<NodeId, Ownership>> {
    if (this.store.getOwnership) return await this.store.getOwnership(ids);

    const result = new Map<NodeId, Ownership>();
    if (this.store.getNodes) {
      for (const [id, node] of await this.store.getNodes(ids)) result.set(id, node.props);
      return result;
    }
    for (const id of new Set(ids)) {
      // A filesystem or command store is handed ids it cannot decode; that is "not here".
      const node = await this.store.getNode(id).catch(() => undefined);
      if (node) result.set(id, node.props);
    }
    return result;
  }

  /** Which parent each id hangs under, from whichever batch read the store offers. */
  private async parentLinksOf(ids: NodeId[]): Promise<Map<NodeId, ParentLink[]>> {
    if (this.store.getParentLinksMany) return await this.store.getParentLinksMany(ids);

    const result = new Map<NodeId, ParentLink[]>();
    for (const id of new Set(ids)) {
      const links = this.store.getParentLinks
        ? await this.store.getParentLinks(id).catch(() => [])
        : (await this.store.getParents(id).catch(() => [])).map((parent) => ({ parentId: parent.id, name: '' }));
      if (links.length > 0) result.set(id, links);
    }
    return result;
  }

  /** The paths in this store `access` may follow to each id; see `pathsIn`. */
  private async traversablePaths(access: Access, ids: NodeId[]): Promise<Map<NodeId, ResolvedPath[]>> {
    return (await this.pathsIn(access, ids)).open;
  }

  /**
   * The paths in this store `access` may follow to each id — execute on every ancestor — and
   * which of the ids this store placed at all.
   *
   * `open` lacks an id with no such path; `held` still has it, so a caller fanning out across
   * mounts knows not to look for it elsewhere. Admin keeps every path but those in a trash
   * (`isTrashPath`): a trashed node is held and has no path, for everyone, until it is restored.
   *
   * `reached` says the store's reach admits `access` to every id. A node with a single path is
   * then open along it, since that path is the only one its reach was made from; only the
   * ancestors of nodes linked more than once are read. `trashed` keeps the paths in a trash too.
   */
  private async pathsIn(access: Access, ids: NodeId[], { reached = false, trashed = false } = {}): Promise<{ open: Map<NodeId, ResolvedPath[]>; held: Set<NodeId> }> {
    const result = new Map<NodeId, ResolvedPath[]>();
    const held = new Set<NodeId>();
    if (ids.length === 0) return { open: result, held };
    const offered = (path: NodePath) => trashed || !isTrashPath(path);

    if (!this.store.resolvePaths) {
      for (const id of new Set(ids)) {
        let entries: NodeEntry[];
        try {
          entries = await this.walkId(access, id);
        } catch {
          continue;
        }
        held.add(id);
        // The walk has no parent id to offer; use the node's own, as `resolveIdEntries` always has.
        const paths = entries.filter((entry) => offered(entry.vfsAbsPath)).map((entry) => ({ path: entry.vfsAbsPath, parentId: entry.id }));
        if (paths.length > 0) result.set(id, paths);
      }
      return { open: result, held };
    }

    const resolved = await this.store.resolvePaths(ids);
    const strip = ({ path, parentId }: StoredPath): ResolvedPath => ({ path, parentId });
    for (const [id, paths] of resolved) {
      held.add(id);
      const live = paths.filter((path) => offered(path.path));
      // Counted with the trash: reach may admit a node through a trashed path alone.
      if (reached && paths.length === 1) {
        if (live.length === 1) result.set(id, live.map(strip));
        resolved.delete(id);
      } else if (live.length < paths.length) resolved.set(id, live);
    }

    if (bypassesAccess(access)) {
      for (const [id, paths] of resolved) if (paths.length > 0) result.set(id, paths.map(strip));
      return { open: result, held };
    }

    const ancestors = new Set<NodeId>();
    for (const paths of resolved.values()) {
      for (const path of paths) for (const ancestor of path.ancestors) ancestors.add(ancestor);
    }
    const owners = await this.ownershipOf([...ancestors]);
    const passable = (id: NodeId) => {
      const owner = owners.get(id);
      return owner !== undefined && verifyAccess(access, owner, 'x');
    };

    for (const [id, paths] of resolved) {
      const open = paths.filter((path) => path.ancestors.every(passable)).map(strip);
      if (open.length > 0) result.set(id, open);
    }
    return { open: result, held };
  }

  /**
   * The ids in this store that `access` can reach and that grant it `level` themselves.
   *
   * Reachable means the store's reach admits the caller, or for a store keeping none, some parent
   * is a directory the caller can pass through (`traversableDirs`); the root is reachable by
   * definition.
   */
  private async reachableIds(access: Access, ids: NodeId[], level?: AccessLevel): Promise<Set<NodeId>> {
    const unique = [...new Set(ids)];
    if (this.store.reachable && !bypassesAccess(access)) {
      const reached = await this.store.reachable(access, unique);
      return new Set([...reached].filter(([, owner]) => level === undefined || verifyAccess(access, owner, level)).map(([id]) => id));
    }
    let held = unique;
    if (level !== undefined || !bypassesAccess(access)) {
      const owners = await this.ownershipOf(unique);
      held = unique.filter((id) => {
        const owner = owners.get(id);
        return owner !== undefined && (level === undefined || verifyAccess(access, owner, level));
      });
    }
    if (bypassesAccess(access)) return new Set(held);

    const links = await this.parentLinksOf(held.filter((id) => id !== this.rootId));
    const parents = new Set<NodeId>();
    for (const list of links.values()) for (const link of list) parents.add(link.parentId);
    const open = await this.traversableDirs(access, [...parents]);

    return new Set(held.filter((id) => id === this.rootId || (links.get(id) ?? []).some((link) => open.has(link.parentId))));
  }

  /**
   * Directories in this store `access` can reach and pass through: execute of their own, and a
   * parent that is such a directory in turn, up to the root.
   *
   * Walked upward a level at a time — one parent-link read and one access-column read per level —
   * rather than resolving every id's full path: the ids here are often thousands of files (the
   * parents of their `position` or `faces` children), but a level up they are a few hundred
   * folders, and a level above that a handful. Each level asks only about ids not already seen,
   * so shared ancestors are read once.
   */
  private async traversableDirs(access: Access, ids: NodeId[]): Promise<Set<NodeId>> {
    if (ids.length === 0) return new Set();

    const owners = new Map<NodeId, Ownership>();
    const parents = new Map<NodeId, NodeId[]>();
    let frontier = [...new Set(ids)];
    for (let depth = 0; frontier.length > 0 && depth <= MAX_PATH_DEPTH; depth++) {
      const [levelOwners, levelLinks] = await Promise.all([
        this.ownershipOf(frontier),
        this.parentLinksOf(frontier.filter((id) => id !== this.rootId)),
      ]);
      const next = new Set<NodeId>();
      for (const id of frontier) {
        const owner = levelOwners.get(id);
        if (!owner) continue;
        owners.set(id, owner);
        // Only a directory the caller can pass through is worth climbing above.
        if (!verifyAccess(access, owner, 'x')) continue;
        const up = [...new Set((levelLinks.get(id) ?? []).map((link) => link.parentId))];
        parents.set(id, up);
        for (const parent of up) if (!owners.has(parent)) next.add(parent);
      }
      frontier = [...next];
    }

    // Top-down over what was read: open when passable and the root, or with an open parent.
    const open = new Map<NodeId, boolean>();
    const isOpen = (id: NodeId): boolean => {
      const known = open.get(id);
      if (known !== undefined) return known;
      open.set(id, false); // a cycle, which the VFS forbids, reads as closed
      const owner = owners.get(id);
      const result = owner !== undefined && verifyAccess(access, owner, 'x') &&
        (id === this.rootId || (parents.get(id) ?? []).some(isOpen));
      open.set(id, result);
      return result;
    };

    return new Set(ids.filter(isOpen));
  }

  /**
   * Whether `access` can reach what is mounted at `mount`: execute on every ancestor of the mount
   * point here. The point itself is not checked — the mounted root stands in for it, and the
   * mounted VFS checks that as the first ancestor of everything under it.
   */
  private async mountReachable(access: Access, mount: Mount): Promise<boolean> {
    if (bypassesAccess(access) || mount.point.id === this.rootId) return true;
    return (await this.traversablePaths(access, [mount.point.id])).has(mount.point.id);
  }

  /**
   * Of `ids`, found in this VFS or any mount, those `access` can reach and read.
   *
   * For results a registry hands back by id: the registry knows nothing about the tree, so its
   * hits are filtered here before anything is told they exist.
   */
  private async visibleIds(access: Access, ids: NodeId[]): Promise<Set<NodeId>> {
    if (ids.length === 0 || bypassesAccess(access)) return new Set(ids);

    const visible = await this.reachableIds(access, ids, 'r');
    const owners = await this.ownershipOf(ids);
    let pending = ids.filter((id) => !owners.has(id));

    for (const mount of this.mountpoints) {
      if (pending.length === 0) break;
      if (!(mount.vfs instanceof LocalNodeVFS) || !(await this.mountReachable(access, mount))) continue;
      for (const id of await mount.vfs.visibleIds(access, pending)) visible.add(id);
      const held = await mount.vfs.ownershipOf(pending);
      pending = pending.filter((id) => !held.has(id));
    }

    return visible;
  }

  /**
   * Whether `access` can walk to the directory holding `path` and pass through it — what an event
   * subscriber must be able to do for the event's node to be visible to it.
   *
   * Resolving the path itself asserts execute on every directory above the last segment, which is
   * exactly the rule; the node may already be gone (a `deleted` event), and a missing last segment
   * is not a refusal.
   */
  private async pathReachable(access: Access, path: NodePath): Promise<boolean> {
    if (bypassesAccess(access) || path === '/') return true;
    try {
      await this.resolvePath(access, path, { readlink: true });
      return true;
    } catch (error) {
      if (error instanceof NodeAccessDeniedError) return false;
      if (!(error instanceof NodeNotFoundError)) throw error;
    }
    // Gone: the directory it was in must still be one the subscriber can pass through.
    try {
      const entry = await this.resolvePath(access, dirname(path));
      return verifyAccess(access, (await entry.vfs.get(ADMIN_ACCESS, entry)).props, 'x');
    } catch {
      return false;
    }
  }

  /**
   * `event` as `access` may hear of it, or undefined when it cannot reach what it is about. A
   * softlink's asks that the folder it is in may be listed too (see `keepListed`). Where a node was
   * moved from is left out when `access` could not have heard of it there.
   */
  private async eventHeardBy(access: Access, event: NodeEvent): Promise<NodeEvent | undefined> {
    if (!(await this.pathReachable(access, event.path))) return undefined;
    if (bypassesAccess(access)) return event;
    const softlink = event.node.type === NODE_TYPE_SOFTLINK;
    const folder = dirname(event.path);
    if (softlink && !(await this.mayList(access, folder))) return undefined;
    if (event.fromPath === undefined || dirname(event.fromPath) === folder) return event;
    if (await (softlink ? this.mayList(access, dirname(event.fromPath)) : this.pathReachable(access, event.fromPath))) return event;
    const { fromPath: _, ...rest } = event;
    return rest;
  }

  /** Whether `access` may list the folder at `path`; not when it is gone or cannot be reached. */
  private async mayList(access: Access, path: NodePath): Promise<boolean> {
    try {
      const folder = await this.resolvePath(access, path);
      const { props } = await folder.vfs.get(ADMIN_ACCESS, folder);
      return verifyAccess(listingAccess(access), props, 'r') && verifyAccess(listingAccess(access), props, 'x');
    } catch {
      return false;
    }
  }

  /** What `mount` answered, or nothing when the caller cannot reach its mount point; asked only when there is something to hide. */
  private async throughMount<T>(access: Access, mount: Mount, found: T[]): Promise<T[]> {
    return found.length === 0 || await this.mountReachable(access, mount) ? found : [];
  }

  /** The registry hits whose every node id `access` can reach and read in this store. */
  private async onlyVisible<T>(access: Access, hits: T[], idsOf: (hit: T) => string[]): Promise<T[]> {
    if (hits.length === 0 || bypassesAccess(access)) return hits;
    const visible = await this.reachableIds(access, hits.flatMap(idsOf), 'r');
    return hits.filter((hit) => idsOf(hit).every((id) => visible.has(id)));
  }

  // ===== Similarity Search =====

  async findSimilar(
    access: Access,
    embeddingType: string,
    data: Uint8Array,
    limit = 10,
    threshold?: number,
    within?: NodeId[],
  ): Promise<SimilarityMatch[]> {
    const matches: SimilarityMatch[] = [];

    if (this.regs.embedding) {
      // Over-fetch: the registry cannot see access, and filtering drops rows.
      const own = await this.regs.embedding.findSimilar(embeddingType, data, bypassesAccess(access) ? limit : limit * 2, threshold, within);
      matches.push(...await this.onlyVisible(access, own, (match) => [match.id]));
    }

    for (const mount of this.mountpoints) {
      matches.push(...await this.throughMount(access, mount, await mount.vfs.findSimilar(access, embeddingType, data, limit, threshold, within)));
    }

    matches.sort((a, b) => b.similarity - a.similarity);
    return matches.slice(0, limit);
  }

  async findAllPairs(
    access: Access,
    embeddingType: string,
    limit = 10,
    threshold?: number,
  ): Promise<SimilarPair[]> {
    const pairs: SimilarPair[] = [];

    // A mount that has never stored this embedding type has no vectors table;
    // that specific error is expected and skipped. Anything else propagates.
    const collect = async (get: () => Promise<SimilarPair[]>): Promise<void> => {
      try {
        // Push element-by-element: an all-pairs result can be very large and
        // `push(...spread)` would overflow the call stack (unlike findSimilar,
        // which returns only `limit` matches).
        const result = await get();
        for (const p of result) pairs.push(p);
      } catch (error) {
        if (!/relation .* does not exist|undefined[_ ]table/i.test(String(error))) throw error;
      }
    };

    if (this.regs.embedding) {
      await collect(async () => await this.onlyVisible(access, await this.regs.embedding!.findAllPairs(embeddingType, limit, threshold), (pair) => [pair.a, pair.b]));
    }
    for (const mount of this.mountpoints) {
      await collect(async () => await this.throughMount(access, mount, await mount.vfs.findAllPairs(access, embeddingType, limit, threshold)));
    }

    return pairs;
  }

  async getVectors(
    access: Access,
    embeddingType: string,
    ids: NodeId[],
  ): Promise<Map<NodeId, Uint8Array>> {
    const vectors = new Map<NodeId, Uint8Array>();
    if (ids.length === 0) return vectors;

    // Same tolerance as findAllPairs: a mount that never stored this embedding
    // type has no vectors table, and that specific error means "none here".
    const collect = async (get: () => Promise<Map<string, Uint8Array>>): Promise<void> => {
      try {
        for (const [id, data] of await get()) vectors.set(id, data);
      } catch (error) {
        if (!/relation .* does not exist|undefined[_ ]table/i.test(String(error))) throw error;
      }
    };

    if (this.regs.embedding) {
      await collect(async () => {
        const own = await this.regs.embedding!.getVectors(embeddingType, ids);
        const visible = await this.reachableIds(access, [...own.keys()], 'r');
        return new Map([...own].filter(([id]) => visible.has(id)));
      });
    }
    for (const mount of this.mountpoints) {
      await collect(async () => {
        const found = await mount.vfs.getVectors(access, embeddingType, ids);
        return found.size === 0 || await this.mountReachable(access, mount) ? found : new Map();
      });
    }

    return vectors;
  }

  // ===== Geo Search =====

  async findNearby(
    access: Access,
    lat: number,
    lng: number,
    radiusMeters = 10000,
    limit = 10,
    filter?: PositionFilter,
  ): Promise<NearbyMatch[]> {
    const matches: NearbyMatch[] = [];

    if (this.regs.position) {
      const own = await this.regs.position.findNearby(lat, lng, radiusMeters, bypassesAccess(access) ? limit : limit * 2, filter);
      matches.push(...await this.onlyVisible(access, own, (match) => [match.id]));
    }

    for (const mount of this.mountpoints) {
      matches.push(...await this.throughMount(access, mount, await mount.vfs.findNearby(access, lat, lng, radiusMeters, limit, filter)));
    }

    matches.sort((a, b) => a.distance - b.distance);
    return matches.slice(0, limit);
  }

  async findWithin(
    access: Access,
    bounds: GeoBounds,
    limit = 100,
    filter?: PositionFilter,
  ): Promise<WithinMatch[]> {
    // Concatenated, not spread into `push`: a whole map's positions are more arguments than a call takes.
    let matches: WithinMatch[] = [];

    if (this.regs.position) {
      matches = await this.onlyVisible(access, await this.regs.position.findWithin(bounds, limit, filter), (match) => [match.id]);
    }

    for (const mount of this.mountpoints) {
      matches = matches.concat(await this.throughMount(access, mount, await mount.vfs.findWithin(access, bounds, limit, filter)));
    }

    return matches.slice(0, limit);
  }

  async gridWithin(access: Access, query: PositionGridQuery): Promise<PositionCell[]> {
    validatePositionGrid(query);
    const asked = withoutKept(access, query, namesIn(query.where, query.firstBy === undefined ? [] : [query.firstBy]));
    const excluded = await this.excludedRoots(query.notWithin);
    return mergePositionGrids(await Promise.all(asked.map((part) => this.gridEverywhere(part.access, part.query, excluded))), query.listUpTo);
  }

  private async gridEverywhere(access: Access, query: PositionGridQuery, excluded: Map<NodeVFS, NodeId[]>): Promise<PositionCell[]> {
    const { notWithin: _notWithin, ...rest } = query;
    const grids: PositionCell[][] = [];
    if (this.regs.position && this.store.gridPositions) {
      grids.push(await this.store.gridPositions({ ...rest, notWithinIds: excluded.get(this), ...readerOf(access) }, this.regs.position));
    }
    for (const mount of this.mountpoints) {
      const counted = mount.vfs instanceof LocalNodeVFS ? await mount.vfs.gridEverywhere(access, query, excluded) : await mount.vfs.gridWithin(access, query);
      grids.push(await this.throughMount(access, mount, counted));
    }
    return mergePositionGrids(grids, query.listUpTo);
  }

  async findContaining(
    access: Access,
    lat: number,
    lng: number,
    limit = 10,
    filter?: PositionFilter,
  ): Promise<NearbyMatch[]> {
    const matches: NearbyMatch[] = [];

    if (this.regs.position) {
      const own = await this.regs.position.findContaining(lat, lng, bypassesAccess(access) ? limit : limit * 2, filter);
      matches.push(...await this.onlyVisible(access, own, (match) => [match.id]));
    }

    for (const mount of this.mountpoints) {
      matches.push(...await this.throughMount(access, mount, await mount.vfs.findContaining(access, lat, lng, limit, filter)));
    }

    matches.sort((a, b) => a.distance - b.distance);
    return matches.slice(0, limit);
  }

  async getPoints(access: Access, ids: NodeId[]): Promise<Map<NodeId, PositionPoint>> {
    const points = new Map<NodeId, PositionPoint>();
    if (ids.length === 0) return points;

    if (this.regs.position) {
      const own = await this.regs.position.getPoints(ids);
      const visible = await this.onlyVisible(access, [...own.keys()], (id) => [id]);
      for (const id of visible) points.set(id, own.get(id)!);
    }
    for (const mount of this.mountpoints) {
      const found = await mount.vfs.getPoints(access, ids);
      if (found.size > 0 && await this.mountReachable(access, mount)) { for (const [id, point] of found) points.set(id, point); }
    }

    return points;
  }

  async trackSummaries(access: Access, ids: NodeId[]): Promise<Map<NodeId, TrackSummary>> {
    const summaries = new Map<NodeId, TrackSummary>();
    if (ids.length === 0) return summaries;

    if (this.regs.track) {
      const own = await this.regs.track.summaries(ids);
      const visible = await this.onlyVisible(access, [...own.keys()], (id) => [id]);
      for (const id of visible) summaries.set(id, own.get(id)!);
    }
    for (const mount of this.mountpoints) {
      const found = await mount.vfs.trackSummaries(access, ids);
      if (found.size > 0 && await this.mountReachable(access, mount)) { for (const [id, summary] of found) summaries.set(id, summary); }
    }

    return summaries;
  }

  // ===== Attribute Queries =====

  /**
   * Fewer than `limit` entries means nothing is left: each store is read until it has given
   * `limit` readable, reachable rows or has none left, and the stores' answers are merged in
   * order. `within` is answered by the store holding its root alone; `notWithin` reaches every
   * store holding one of its roots.
   */
  async query(access: Access, query: NodeQuery): Promise<NodeQueryEntry[]> {
    const excluded = await this.excludedRoots(query.notWithin);
    if (query.within === undefined) return await this.queryEverywhere(access, query, excluded);
    return await this.queryWithin(access, await this.scopeRoot(access, query.within), query, excluded);
  }

  /**
   * The root a `within` names, resolved with the caller's access, which needs read and execute on
   * it as listing it does.
   */
  private async scopeRoot(access: Access, path: NodePath): Promise<NodeEntry> {
    const root = await this.resolvePath(access, path);
    const node = await root.vfs.get(ADMIN_ACCESS, root);
    assertAccess(access, node, 'r');
    assertAccess(access, node, 'x');
    return root;
  }

  /**
   * `notWithin`'s roots, resolved with administrative access and grouped by the VFS holding each.
   * A root that does not resolve is left out.
   */
  private async excludedRoots(paths: NodePath[] | undefined): Promise<Map<NodeVFS, NodeId[]>> {
    const roots = new Map<NodeVFS, NodeId[]>();
    for (const path of paths ?? []) {
      const entry = await this.resolvePath(ADMIN_ACCESS, path).catch((error) => {
        if (error instanceof NodeNotFoundError) return undefined;
        throw error;
      });
      if (entry) roots.set(entry.vfs, [...roots.get(entry.vfs) ?? [], entry.id]);
    }
    return roots;
  }

  /** The mount that `vfs` is, or lies within, among this VFS's mounts. */
  private mountHolding(vfs: NodeVFS): Mount | undefined {
    return this.mountpoints.find((mount) => mount.vfs === vfs || (mount.vfs instanceof LocalNodeVFS && mount.vfs.mountHolding(vfs) !== undefined));
  }

  /** `query` within `root`, asked of the store that holds it; paths come back in this VFS's terms. */
  private async queryWithin(access: Access, root: NodeEntry, query: NodeQuery, excluded: Map<NodeVFS, NodeId[]>): Promise<NodeQueryEntry[]> {
    const { within: _within, notWithin: _notWithin, ...rest } = query;
    if (root.vfs === this) return await this.queryStore(access, { ...rest, withinId: root.id, notWithinIds: excluded.get(this) });

    const mount = this.mountHolding(root.vfs);
    if (!(mount?.vfs instanceof LocalNodeVFS)) return [];
    const found = await mount.vfs.queryWithin(access, root, query, excluded);
    return found.map((entry) => ({ ...entry, absPath: join(mount.point.vfsAbsPath, entry.absPath) }));
  }

  /** `query` of this VFS's store and every mount, merged in order. */
  private async queryEverywhere(access: Access, query: NodeQuery, excluded: Map<NodeVFS, NodeId[]>): Promise<NodeQueryEntry[]> {
    const { within: _within, notWithin: _notWithin, ...rest } = query;
    const entries = await this.queryStore(access, { ...rest, notWithinIds: excluded.get(this) });

    for (const mount of this.mountpoints) {
      const answered = mount.vfs instanceof LocalNodeVFS ? await mount.vfs.queryEverywhere(access, query, excluded) : await mount.vfs.query(access, rest);
      const mounted = await this.throughMount(access, mount, answered);
      for (const entry of mounted) {
        entries.push({ ...entry, absPath: join(mount.point.vfsAbsPath, entry.absPath) });
      }
    }

    const dir = query.orderBy?.dir ?? 'asc';
    const sign = dir === 'desc' ? -1 : 1;
    entries.sort((a, b) => {
      if (a.sortValue !== b.sortValue) {
        return compareText(a.sortValue ?? '', b.sortValue ?? '', query.orderBy?.collation) * sign;
      }
      if (a.id === b.id) return a.absPath < b.absPath ? -1 : a.absPath > b.absPath ? 1 : 0;
      return (a.id < b.id ? -1 : 1) * sign;
    });

    return entries.slice(0, query.limit);
  }

  /**
   * This store's rows, in its order, until `limit` entries are in hand or the store has none left.
   * A row the caller cannot read, or reach by a path it could walk, is dropped, and the store is
   * asked again from after it. A store keeping reach drops those rows itself (`reader`), so it is
   * asked for what is still wanted; any other is asked for twice that, more while a run of refused
   * rows goes on, so a feed never ends early behind rows its reader cannot see. A node that keeps
   * attrs from a visitor (`VISITOR_ATTRS_ATTR`) is no answer to a query by such attrs, which would tell them.
   * A softlink is an answer only where the caller may list the folder it is in (`keepListed`).
   */
  private async queryStore(access: Access, { trashed, ...query }: StoreNodeQuery & Pick<NodeQuery, 'trashed'>): Promise<NodeQueryEntry[]> {
    const entries: NodeQueryEntry[] = [];
    if (!this.store.queryNodes || query.limit <= 0) return entries;

    const filtered = !bypassesAccess(access);
    const reached = filtered && this.store.reachable !== undefined;
    const asksKept = asksWithheld(access, namesIn(query.where, query.orderBy && [query.orderBy.ref]));
    let after = query.after;
    let asked = 0;
    for (;;) {
      const remaining = query.limit - entries.length;
      asked = filtered && !reached ? Math.max(2 * remaining, Math.min(2 * asked, QUERY_BATCH_MAX)) : remaining;
      const rows = await this.store.queryNodes({ ...query, after, limit: asked, ...(reached ? { reader: access } : {}) });
      const readable = rows.filter((row) => verifyAccess(access, row.node.props, 'r') && !(asksKept && withholdsAttrs(access, row.node)));

      // One batched resolution for the whole batch rather than a walk per row.
      const { open } = await this.pathsIn(access, readable.map((row) => row.node.id), { reached, trashed });
      await this.keepListed(access, readable.map((row) => row.node), open);
      for (const row of readable) {
        // No reachable path (in a trash unless asked for, behind a directory the caller cannot pass) drops the row.
        for (const resolved of open.get(row.node.id) ?? []) {
          entries.push({ id: row.node.id, absPath: resolved.path, node: shownTo(access, row.node), sortValue: row.sortValue });
        }
      }

      if (entries.length >= query.limit || rows.length < asked) return entries;
      const last = rows[rows.length - 1];
      after = { value: last.sortValue, id: last.node.id };
    }
  }

  /**
   * Takes from `open` the paths of `nodes`' softlinks in a folder `access` may pass through but not
   * list. A softlink is made readable by all, so its own mode says nothing of who may know its name
   * and its target: listing its folder does.
   */
  private async keepListed(access: Access, nodes: Node[], open: Map<NodeId, ResolvedPath[]>): Promise<void> {
    const links = bypassesAccess(access) ? [] : nodes.filter((node) => node.type === NODE_TYPE_SOFTLINK && open.has(node.id));
    if (links.length === 0) return;
    const folders = await this.ownershipOf([...new Set(links.flatMap((link) => open.get(link.id)!.map((path) => path.parentId)))]);
    const lister = listingAccess(access);
    for (const { id } of links) {
      open.set(
        id,
        open.get(id)!.filter(({ parentId }) => {
          const folder = folders.get(parentId);
          return folder !== undefined && verifyAccess(lister, folder, 'r');
        }),
      );
    }
  }

  /** How many nodes are within `path`, up to `cap`; see `NodeStore.countWithin`. */
  async countWithin(access: Access, path: NodePath, cap: number): Promise<number> {
    return await this.countIn(await this.scopeRoot(access, path), cap);
  }

  private async countIn(root: NodeEntry, cap: number): Promise<number> {
    if (root.vfs === this) return await this.store.countWithin?.(root.id, cap) ?? 0;
    const mount = this.mountHolding(root.vfs);
    return mount?.vfs instanceof LocalNodeVFS ? await mount.vfs.countIn(root, cap) : 0;
  }

  async findLinks(access: Access, targets: NodePath | NodePath[], limit = 10000, opts: FindLinksOptions = {}): Promise<LinkEntry[]> {
    return await this.findLinksIn(access, Array.isArray(targets) ? targets : [targets], limit, false, opts);
  }

  async findLinksUnder(access: Access, paths: NodePath[], limit = 10000, opts: FindLinksOptions = {}): Promise<LinkEntry[]> {
    return await this.findLinksIn(access, paths, limit, true, opts);
  }

  /** `findLinks`, or with `under` `findLinksUnder`: this store's links and every mount's. */
  private async findLinksIn(access: Access, wanted: NodePath[], limit: number, under: boolean, opts: FindLinksOptions): Promise<LinkEntry[]> {
    const entries: LinkEntry[] = [];
    if (wanted.length === 0 || limit <= 0) return entries;
    const pathsOf = async (links: Node[]) => (await this.pathsIn(access, links.map((link) => link.id), { trashed: opts.trashed })).open;

    const find = under ? this.store.findSoftlinksUnder?.bind(this.store) : this.store.findSoftlinks?.bind(this.store);
    if (find) {
      // Access filtering and unresolvable ids drop rows the store cannot account for, so it is asked
      // for more than is wanted, and for more again while too few are left and it may have others.
      for (let asked = limit * 2;; asked *= 4) {
        const links = await find(wanted, asked);
        const readable = links.filter((link) => verifyAccess(access, link.props, 'r'));

        const resolved = await pathsOf(readable);
        if (opts.listed) await this.keepListed(access, readable, resolved);

        const found = readable.flatMap((link) =>
          (resolved.get(link.id) ?? []).map((entry): LinkEntry => ({
            id: link.id,
            absPath: entry.path,
            parentId: entry.parentId,
            target: link.props.softlink!,
            node: shownTo(access, link),
          }))
        );
        if (found.length < limit && links.length >= asked) continue;
        for (const entry of found) entries.push(entry);
        break;
      }
    }

    // A relative link points wherever its directory says, so it is resolved against each path it
    // has here, one in a trash against the path it was trashed from, and found by what it resolves to.
    const relative = this.store.findRelativeSoftlinks
      ? (await this.store.findRelativeSoftlinks(RELATIVE_LINK_LIMIT)).filter((link) => link.props.softlink && verifyAccess(access, link.props, 'r'))
      : [];
    if (relative.length > 0) {
      const exact = new Set(wanted);
      const points = (target: NodePath) => under ? wanted.some((path) => isPathWithin(target, path)) : exact.has(target);
      const resolved = await pathsOf(relative);
      if (opts.listed) await this.keepListed(access, relative, resolved);
      for (const link of relative) {
        for (const entry of resolved.get(link.id) ?? []) {
          const target = join(dirname(await this.untrashedPath(access, entry.path)), link.props.softlink!);
          if (points(target)) entries.push({ id: link.id, absPath: entry.path, parentId: entry.parentId, target, node: shownTo(access, link) });
        }
      }
    }

    // Targets are passed down unchanged: a softlink stores whatever path was
    // given to it, and mounted stores hold links written in their own terms.
    for (const mount of this.mountpoints) {
      const found = under ? await mount.vfs.findLinksUnder(access, wanted, limit, opts) : await mount.vfs.findLinks(access, wanted, limit, opts);
      const mounted = await this.throughMount(access, mount, found);
      for (const entry of mounted) {
        entries.push({ ...entry, absPath: join(mount.point.vfsAbsPath, entry.absPath) });
      }
    }

    return entries.slice(0, limit);
  }

  /**
   * The path a restore would give what is at `path` in a trash, as the entry holding it says
   * (`EntryAttrs`): in the folder it came from, where that is now, else where it was. `path` itself
   * outside a trash, and where no entry `access` may read says. The trash is its user's to write, so
   * an entry may say anything.
   */
  private async untrashedPath(access: Access, path: NodePath): Promise<NodePath> {
    if (!isTrashPath(path)) return path;
    // `/home/<user>/.trash/<entry>/<name>/…`, or `…/.trash/<batch>/<entry>/<name>/…`.
    const names = path.split('/');
    for (let depth = 5; depth <= 6 && depth < names.length; depth++) {
      const entry = await this.get<{ [K in keyof EntryAttrs]: unknown }>(access, names.slice(0, depth).join('/')).catch(() => undefined);
      const { origPath, origParentId } = entry?.attrs ?? {};
      if (typeof origPath !== 'string' || !origPath) continue;
      const folders = typeof origParentId === 'string' ? (await this.pathsIn(access, [origParentId])).open.get(origParentId) ?? [] : [];
      const moved = folders.length > 0 && !folders.some((folder) => folder.path === dirname(origPath));
      return join(moved ? join(folders[0].path, basename(origPath)) : origPath, ...names.slice(depth + 1));
    }
    return path;
  }

  async ensureAttrIndexes(access: Access, indexes: IndexDecl[]): Promise<void> {
    if (!isAdmin(access)) throw new NodeAccessDeniedError(this.store.rootId, 'ensureAttrIndexes');
    await this.store.ensureAttrIndexes?.(indexes);
    // The pg store is normally mounted at `/` under a router-only root, whose own store has no
    // indexes to make, so every mount is asked too.
    for (const mount of this.mountpoints) await mount.vfs.ensureAttrIndexes(access, indexes);
  }

  async releaseOwner(access: Access, release: OwnerRelease): Promise<ReleasedOwner> {
    if (!isAdmin(access)) throw new NodeAccessDeniedError(this.store.rootId, 'releaseOwner');
    const released = await this.store.releaseOwner?.(release, access.uid) ?? { owned: 0, acl: 0 };
    for (const mount of this.mountpoints) {
      const mounted = await mount.vfs.releaseOwner(access, release);
      released.owned += mounted.owned;
      released.acl += mounted.acl;
    }
    return released;
  }

  async countNamed(access: Access, named: NamedId, except: NodeId[]): Promise<IdNamed> {
    if (!isAdmin(access)) throw new NodeAccessDeniedError(this.store.rootId, 'countNamed');
    const counts = await this.store.countNamed?.(named, except) ?? { owned: 0, acl: 0, born: 0, changed: 0, modified: 0 };
    for (const mount of this.mountpoints) {
      const mounted = await mount.vfs.countNamed(access, named, except);
      for (const key of Object.keys(counts) as (keyof IdNamed)[]) counts[key] += mounted[key];
    }
    return counts;
  }

  async reachNamed(access: Access): Promise<{ uids: UserId[]; gids: GroupId[] }> {
    if (!isAdmin(access)) throw new NodeAccessDeniedError(this.store.rootId, 'reachNamed');
    const uids = new Set<UserId>();
    const gids = new Set<GroupId>();
    for (const named of [await this.store.reachNamed?.(), ...await Promise.all(this.mountpoints.map((mount) => mount.vfs.reachNamed(access)))]) {
      for (const uid of named?.uids ?? []) uids.add(uid);
      for (const gid of named?.gids ?? []) gids.add(gid);
    }
    return { uids: [...uids].sort((a, b) => a - b), gids: [...gids].sort((a, b) => a - b) };
  }

  async audit(access: Access, query: AuditQuery): Promise<AuditRecord[]> {
    if (!isAdmin(access)) throw new NodeAccessDeniedError(this.store.rootId, 'audit');

    const limit = query.limit ?? 100;
    const records = this.store.auditing ? await this.store.queryAudit!({ ...query, limit }) : [];

    // The pg store is normally mounted at `/` under a router-only root, so the
    // trail lives one level down. A mount's records carry paths
    // relative to its mount point; the prefix goes in the same way.
    for (const mount of this.mountpoints) {
      const point = mount.point.vfsAbsPath;
      let pathPrefix: NodePath | undefined;
      if (query.pathPrefix !== undefined) {
        if (isPathWithin(point, query.pathPrefix)) {
          pathPrefix = undefined;
        } else if (isPathWithin(query.pathPrefix, point)) {
          pathPrefix = join('/', query.pathPrefix.slice(point.length));
        } else {
          continue;
        }
      }

      const rebase = (path: NodePath) => join(point, path);
      for (const r of await mount.vfs.audit(access, { ...query, pathPrefix, limit })) {
        records.push({ ...r, path: rebase(r.path), ...(r.fromPath ? { fromPath: rebase(r.fromPath) } : {}) });
      }
    }

    const order = query.after !== undefined ? -1 : 1;
    return records.sort((a, b) => (a.id < b.id ? order : a.id > b.id ? -order : 0)).slice(0, limit);
  }

  async appendAccessLog(records: AccessRecord[]): Promise<boolean> {
    if (this.store.auditing) {
      await this.store.appendAccessLog!(records);
      return true;
    }
    for (const mount of this.mountpoints) {
      if (await mount.vfs.appendAccessLog(records)) return true;
    }
    return false;
  }

  async accessLog(access: Access, query: AccessLogQuery): Promise<AccessRecord[]> {
    if (!isAdmin(access)) throw new NodeAccessDeniedError(this.store.rootId, 'accessLog');

    // Paths in the access log are absolute: they are recorded as the client named them, not
    // relative to the mount whose store keeps the log.
    const limit = query.limit ?? 100;
    const records = this.store.auditing ? await this.store.queryAccessLog!({ ...query, limit }) : [];
    for (const mount of this.mountpoints) records.push(...await mount.vfs.accessLog(access, { ...query, limit }));

    const order = query.after !== undefined ? -1 : 1;
    return records.sort((a, b) => (a.id < b.id ? order : a.id > b.id ? -order : 0)).slice(0, limit);
  }

  async accessLogPurge(access: Access, purge: AccessLogPurge): Promise<number> {
    if (!isAdmin(access)) throw new NodeAccessDeniedError(this.store.rootId, 'accessLogPurge');

    let purged = this.store.auditing ? await this.store.purgeAccessLog!(purge) : 0;
    for (const mount of this.mountpoints) purged += await mount.vfs.accessLogPurge(access, purge);
    return purged;
  }

  /**
   * `within` is counted by the store holding its root alone. Otherwise every store is asked and
   * the buckets merged, `counts` by name. `minCount` is then a property of the merged bucket, so
   * the store under this VFS's root — the one holding the tree, which the mounts only add to — is
   * asked for the buckets that could still reach it after the others' counts are added, and the
   * mounts for every bucket.
   */
  async aggregate(access: Access, query: NodeAggregateQuery): Promise<AggregateBucket[]> {
    validateAggregateExtras(query);
    const excluded = await this.excludedRoots(query.notWithin);
    const root = query.within === undefined ? undefined : await this.scopeRoot(access, query.within);
    const refs = [...query.group.flatMap((group) => isColumnGroup(group) ? [] : [group.ref]), ...[query.sum, query.notWithinBy].filter((ref) => ref !== undefined)];
    const asked = withoutKept(access, query, namesIn([...query.where ?? [], ...Object.values(query.counts ?? {}).flat()], refs));
    const answer = (part: { access: Access; query: NodeAggregateQuery }) =>
      root ? this.aggregateWithin(part.access, root, part.query, excluded) : this.aggregateEverywhere(part.access, part.query, excluded);
    if (asked.length === 1) return await answer(asked[0]);

    // Whether a bucket counts enough rows is known once its parts are added.
    const answers = await Promise.all(asked.map((part) => answer({ ...part, query: { ...part.query, minCount: undefined } })));
    return mergeBuckets(answers).filter((bucket) => bucket.count >= (query.minCount ?? 1)).sort((a, b) => compareAggregateKeys(a.key, b.key));
  }

  private async aggregateWithin(access: Access, root: NodeEntry, query: NodeAggregateQuery, excluded: Map<NodeVFS, NodeId[]>): Promise<AggregateBucket[]> {
    const { within: _within, notWithin: _notWithin, ...rest } = query;
    if (root.vfs === this) return await this.store.groupCount?.({ ...rest, withinId: root.id, notWithinIds: excluded.get(this), ...readerOf(access) }) ?? [];
    const mount = this.mountHolding(root.vfs);
    return mount?.vfs instanceof LocalNodeVFS ? await mount.vfs.aggregateWithin(access, root, query, excluded) : [];
  }

  private async aggregateEverywhere(access: Access, query: NodeAggregateQuery, excluded: Map<NodeVFS, NodeId[]>): Promise<AggregateBucket[]> {
    const { within: _within, notWithin: _notWithin, minCount, ...rest } = query;
    let merged: AggregateBucket[] = [];
    const add = (buckets: AggregateBucket[]) => {
      merged = mergeBuckets([merged, buckets]);
    };
    const fromMount = async (mount: Mount, floor?: number) => {
      if (!(await this.mountReachable(access, mount))) return [];
      const asked = { ...rest, ...(floor !== undefined ? { minCount: floor } : {}) };
      return mount.vfs instanceof LocalNodeVFS ? await mount.vfs.aggregateEverywhere(access, asked, excluded) : await mount.vfs.aggregate(access, asked);
    };

    const rootMount = this.mountpoints.find((mount) => mount.point.id === this.rootId);
    const others = this.mountpoints.filter((mount) => mount !== rootMount);
    if (rootMount && this.store.groupCount) add(await this.store.groupCount({ ...rest, notWithinIds: excluded.get(this), ...readerOf(access) }));
    for (const mount of others) add(await fromMount(mount));

    // A bucket reaches `minCount` only if the root's store holds at least `minCount` less the most
    // any bucket gathered elsewhere.
    const gathered = Math.max(0, ...merged.map((bucket) => bucket.count));
    const floor = minCount === undefined ? undefined : Math.max(1, minCount - gathered);
    if (rootMount) add(await fromMount(rootMount, floor));
    else if (this.store.groupCount) {
      add(await this.store.groupCount({ ...rest, ...(floor !== undefined ? { minCount: floor } : {}), notWithinIds: excluded.get(this), ...readerOf(access) }));
    }

    // `sum` stays absent unless it was asked for — a store that does not
    // implement it must not look like one that summed to zero.
    return merged
      .filter((bucket) => bucket.count >= (minCount ?? 1))
      .map((bucket) => ({ ...bucket, ...(query.sum !== undefined ? { sum: bucket.sum ?? 0 } : {}) }))
      .sort((a, b) => compareAggregateKeys(a.key, b.key));
  }

  // ===== Path Utilities =====

  /** `path` as the one way to write it, so that two paths to compare are: without `.`, `..` or a slash at its end. */
  protected normalizePath(path: NodePath): NodePath {
    const normalized = normalize(path);
    if (normalized === '.') return '/';
    return normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
  }

  async resolvePath(
    access: Access,
    path: NodePath,
    opts?: NodeResolveOptions,
  ): Promise<NodeEntry> {
    return this.resolvePathInternal(access, path, 0, opts);
  }

  /** What resolving `path` walks through and leads to, as far as `access` gets. */
  private async walkPath(access: Access, path: NodePath): Promise<WalkedPath> {
    /** The last node reached in each VFS along one path, and what was left to walk. */
    type Reached = Map<LocalNodeVFS, { id: NodeId; rest: string[] }>;
    const walked: { path: NodePath; reached: Reached }[] = [{ path: this.normalizePath(path), reached: new Map() }];
    let id: NodeId | undefined;
    try {
      const entry = await this.resolvePathInternal(access, path, 0, {
        onFollow: (next) => walked.push({ path: this.normalizePath(next), reached: new Map() }),
        onReach: (vfs, id, rest) => walked[walked.length - 1].reached.set(vfs, { id, rest }),
      });
      id = entry.id;
    } catch (error) {
      // It leads nowhere yet, or nowhere `access` may go; the walk so far says where it would.
      logger.debug('softlinks followed to a path that does not resolve', { path, error });
    }

    const passed = new Set<NodeId>();
    const legs: WalkedLeg[] = [];
    for (const { path, reached } of walked) {
      const names = new Set([path]);
      for (const [vfs, { id, rest }] of reached) {
        for (const name of await this.namesIn(vfs, id)) {
          names.add(join(name.path, ...rest));
          for (const ancestor of name.ancestors) passed.add(ancestor);
        }
        passed.add(id);
      }
      legs.push({ path, names: [...names] });
    }
    return { legs, passed, ...(id !== undefined ? { id } : {}) };
  }

  /**
   * Every path of a node of `vfs`, this VFS or one mounted in it, as this VFS's events give them,
   * whoever may know of them. None when its store cannot tell, or is away.
   */
  private async namesIn(vfs: LocalNodeVFS, id: NodeId): Promise<StoredPath[]> {
    if (vfs === this) {
      try {
        return (await this.store.resolvePaths?.([id]))?.get(id) ?? [];
      } catch (error) {
        logger.warn('the names of a followed node were not read', { id, error });
        return [];
      }
    }
    const mount = this.mountHolding(vfs);
    if (!(mount?.vfs instanceof LocalNodeVFS)) return [];
    const mountPath = mount.point.absPath || mount.point.vfsAbsPath;
    return (await mount.vfs.namesIn(vfs, id)).map((name) => ({ ...name, path: join(mountPath, name.path) }));
  }

  private async resolvePathInternal(
    access: Access,
    path: NodePath,
    depth: number,
    opts?: WalkOptions,
  ): Promise<NodeEntry> {
    if (depth > MAX_SOFTLINK_DEPTH) {
      throw new NodeSoftlinkLoopError();
    }
    const forcereadmount = path.startsWith('!');
    const follow = opts?.follow !== false; // default true
    const readlink = opts?.readlink ?? false; // default false
    const readmount = (opts?.readmount || forcereadmount) ?? false; // default false

    const strippedPath = path.startsWith('!') ? path.slice(1) : path;
    const normalizedPath = this.normalizePath(strippedPath);

    if (normalizedPath === '/') {
      if (!readmount) {
        const mount = this.mountpoints.find((m) => m.point.id === this.rootId);

        if (mount) {
          return await this.resolveInMount(access, '/', () => mount.vfs.resolvePath(access, '/', opts), depth, opts);
        }
      }

      return {
        id: this.rootId,
        vfs: this,
        vfsAbsPath: '/',
        absPath: '/',
      };
    }

    const rootEntry = await this.resolvePath(access, '/', { ...opts, readmount: forcereadmount });

    if (rootEntry.vfs === this) {
      const segments = normalizedPath.split('/').filter(Boolean);
      let accumulatedPath = '';
      opts?.onReach?.(this, this.rootId, segments);

      // The whole path in one recursive descent where the store can do it. This
      // only fetches the nodes — every per-level check below still runs in
      // order, so a mount point or a softlink diverts at its own level and the
      // levels past it are never used. The chain stops wherever the hierarchy
      // does, and the loop falls back to a single lookup for anything it did
      // not cover.
      let resolved, root: PathNode;
      try {
        resolved = await this.store.resolveChain?.(this.rootId, segments);
        root = resolved?.root ?? await this.store.getNode(this.rootId);
      } catch (error) {
        // A root that is gone, its storage away, is known to the store by its id alone.
        if (error instanceof NodeNotFoundError) throw new NodeNotFoundError(normalizedPath);
        throw error;
      }
      let node: PathNode = root;
      const chain = resolved?.entries ?? [];

      for (let i = 0; i < segments.length; i++) {
        const segment = segments[i];

        accumulatedPath += '/' + segment;

        // Traversal requires execute permission on every path component
        assertAccess(access, node, 'x');

        // One indexed lookup per level: name is unique within a parent, and the
        // child node comes back with it, so a level costs a single query.
        const child: PathNode | undefined = chain[i] ?? (await this.store.getChildren(node.id, { name: segment }))[0]?.node;

        if (!child) {
          throw new NodeNotFoundError(normalizedPath);
        }
        opts?.onReach?.(this, child.id, segments.slice(i + 1));

        // `readmount` keeps only the last segment's mount; a forced one (`!`) keeps them all
        if (!readmount || (!forcereadmount && i < segments.length - 1)) {
          const mount = this.mountpoints.find((m) => m.point.id === child.id);

          if (mount) {
            const restPath = '/' + segments.slice(i + 1).join('/');
            return await this.resolveInMount(
              access,
              accumulatedPath,
              async () => {
                try {
                  return { ...await mount.vfs.resolvePath(access, restPath, opts), absPath: normalizedPath };
                } catch (error) {
                  // The mount only knows the path from its own root; say the one the caller asked for.
                  if (error instanceof NodeNotFoundError) throw new NodeNotFoundError(normalizedPath);
                  throw error;
                }
              },
              depth,
              opts,
            );
          }
        }

        node = child;

        // Handle softlinks
        if (node.props.softlink && follow) {
          const isLastSegment = i === segments.length - 1;

          // If readlink=true and this is the last segment, don't follow
          if (isLastSegment && readlink) {
            continue; // Return the link node itself
          }

          return this.followSoftlink(
            access,
            {
              target: node.props.softlink,
              dir: dirname(accumulatedPath),
              name: segment,
              owner: node.props.uid,
              rest: segments.slice(i + 1),
            },
            depth,
            opts,
          );
        }
      }

      return {
        id: node.id,
        vfs: this,
        vfsAbsPath: normalizedPath,
        absPath: normalizedPath,
      };
    }

    return await this.resolveInMount(access, '/', () => rootEntry.vfs.resolveEntry(access, path, opts), depth, opts);
  }

  /**
   * Resolve through the VFS mounted at `mountPath`, following here a softlink it hands up. `depth`
   * is how many softlinks this walk has followed so far.
   */
  private async resolveInMount(
    access: Access,
    mountPath: NodePath,
    resolve: () => Promise<NodeEntry>,
    depth: number,
    opts?: WalkOptions,
  ): Promise<NodeEntry> {
    try {
      return await resolve();
    } catch (error) {
      if (!(error instanceof SoftlinkRedirect)) throw error;
      return await this.followSoftlink(access, { ...error.step, dir: join(mountPath, error.step.dir) }, depth, opts);
    }
  }

  /**
   * Resolve the path a softlink leads to: its target, relative to the directory holding the link
   * unless absolute, followed by the rest of the walk. A mounted VFS hands it to the VFS above. A
   * walk to be written goes through only a link `assertSoftlinkWritable` allows. `depth` is how many
   * softlinks the walk had followed before this one.
   */
  private followSoftlink(access: Access, step: SoftlinkStep, depth: number, opts?: WalkOptions): Promise<NodeEntry> {
    if (this.mounted) throw new SoftlinkRedirect(step);
    if (opts?.write) assertSoftlinkWritable(access, step.owner, join(step.dir, step.name));
    const target = isAbsolute(step.target) ? step.target : join(step.dir, step.target);
    const path = join(target, ...step.rest);
    opts?.onFollow?.(path);
    return this.resolvePathInternal(access, path, depth + 1, opts);
  }

  /**
   * That `entry`, which resolved, has no node, in the caller's words: the store knows only its id.
   * Resolving a mount's root reads nothing, so a mount whose storage is away is first missed here.
   */
  private entryMissing(entry: NodeEntry): NodeNotFoundError {
    const path = entry.absPath || entry.vfsAbsPath;
    const away = this.mounted && entry.id === this.rootId;
    return new NodeNotFoundError(away ? `${path} (what is mounted there is away)` : path);
  }

  /** The node of a resolved entry of this VFS's own. */
  private async entryNode<T extends NodeAttrs = NodeAttrs>(entry: NodeEntry, tx?: Transaction): Promise<Node<T>> {
    try {
      return await this.store.getNode<T>(entry.id, tx);
    } catch (error) {
      if (error instanceof NodeNotFoundError) throw this.entryMissing(entry);
      throw error;
    }
  }

  // ===== Public Node Operations =====

  async get<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    ref: NodeReference,
    opts?: NodeResolveOptions,
  ): Promise<Node<T>> {
    const entry = await this.resolveEntry(access, ref, opts);

    if (entry.vfs === this) {
      const node = await this.entryNode<T>(entry);
      assertAccess(access, node, 'r');
      return shownTo(access, node);
    }

    return await entry.vfs.get<T>(access, entry, opts);
  }

  async children<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    parentRef: NodeReference,
    opts?: NodeResolveOptions & ChildrenOptions,
  ): Promise<NodeChildEntry<T>[]> {
    const entry = await this.resolveEntry(access, parentRef, opts);

    if (entry.vfs === this) {
      if (opts?.page && opts.filter?.name) {
        throw new NodeInvalidOperationError('a page of children cannot be filtered by name');
      }

      // Check read and execute access to the parent directory; its children are each judged as `access`.
      const parent = await this.entryNode(entry);
      assertAccess(listingAccess(access), parent, 'r');
      assertAccess(listingAccess(access), parent, 'x');

      let result = await this.readableChildren<T>(access, entry.id, opts);

      // Apply name filter if specified
      if (opts?.filter?.name) {
        const regex = typeof opts.filter.name === 'string' ? globToRegex(opts.filter.name) : opts.filter.name;
        result = result.filter((c) => regex.test(c.name));
      }

      [result] = await this.withReadableCounts(access, [result], opts);
      result = await this.withMountedRoots(access, result, opts);

      if (opts?.childLinks) {
        // What a mount point holds beneath its mount is in no listing.
        const listed = result.map((child) => child.node.id).filter((id) => !this.mountpoints.some((m) => m.point.id === id));
        const links = await this.readableLinks(access, await this.childLinksFor(listed));
        result = result.map((child) => ({ ...child, children: links.get(child.node.id) ?? [] }));
      }

      return result;
    }

    return await entry.vfs.children<T>(access, entry, opts);
  }

  /**
   * The children of a directory the caller may read, or one page of them, each page one store
   * query (no getNode per child). A child the caller may not read is left out, as `query` leaves
   * it out: a private album in a shared folder is not listed at all, rather than listed with its
   * name and attrs and nothing inside. A page is read on past hidden children until it holds
   * `limit` or the store has no more, so fewer than `limit` still means the listing has ended.
   */
  private async readableChildren<T extends NodeAttrs>(
    access: Access,
    id: NodeId,
    opts?: Pick<ChildrenOptions, 'page' | 'types' | 'attrs'>,
  ): Promise<NodeChildEntry<T>[]> {
    const readable = (listed: NodeChildEntry<T>[]) => readableEntries(access, listed);
    // What a node keeps from a visitor is told by an attr of its own, so that is read too.
    const attrs = opts?.attrs && isVisitor(access) ? [...opts.attrs, VISITOR_ATTRS_ATTR] : opts?.attrs;
    const read = { ...(opts?.types ? { types: opts.types } : {}), ...(attrs ? { attrs } : {}) };
    const page = opts?.page;
    if (!page) return readable(await this.store.getChildren<T>(id, read));

    const result: NodeChildEntry<T>[] = [];
    let after = page.after;
    while (result.length < page.limit) {
      const listed = await this.store.getChildren<T>(id, { page: { limit: page.limit, ...(after !== undefined ? { after } : {}) }, ...read });
      result.push(...readable(listed));
      if (listed.length < page.limit) break;
      after = listed[listed.length - 1].name;
    }
    return result.slice(0, page.limit);
  }

  async childrenMany<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    refs: NodeReference[],
    opts?: NodeResolveOptions & ChildCountOptions,
  ): Promise<PromiseSettledResult<NodeChildEntry<T>[]>[]> {
    return await this.byOwner(access, refs, opts, undefined, (vfs, entries) => {
      return vfs === this ? this.listBatches<T>(access, entries, opts) : vfs.childrenMany<T>(access, entries, opts);
    });
  }

  /** `childrenMany` over entries of this VFS's own, `LIST_BATCH` directories per read. */
  private async listBatches<T extends NodeAttrs>(
    access: Access,
    entries: NodeEntry[],
    opts?: NodeResolveOptions & ChildCountOptions,
  ): Promise<PromiseSettledResult<NodeChildEntry<T>[]>[]> {
    const results: PromiseSettledResult<NodeChildEntry<T>[]>[] = [];

    for (let start = 0; start < entries.length; start += LIST_BATCH) {
      const batch = entries.slice(start, start + LIST_BATCH);
      const named = new Map(batch.map((entry) => [entry.id, entry]));
      const ids = [...named.keys()];

      // Each directory checked as `children` checks it.
      const directories = await this.readNodes(ids);
      const refused = new Map<NodeId, unknown>();
      for (const id of ids) {
        const directory = directories.get(id);
        try {
          if (!directory) {
            throw this.entryMissing(named.get(id)!);
          }
          assertAccess(listingAccess(access), directory, 'r');
          assertAccess(listingAccess(access), directory, 'x');
        } catch (error) {
          refused.set(id, error);
        }
      }

      const listed = ids.filter((id) => !refused.has(id));
      const stored = await this.childrenOf<T>(listed, refused);
      // Without what the caller may not read, as `children` lists it.
      const readable = listed.map((id) => readableEntries(access, stored.get(id) ?? []));
      const counted = await this.withReadableCounts(access, readable, opts);
      const listings = new Map(listed.map((id, i) => [id, counted[i]]));

      for (const entry of batch) {
        if (refused.has(entry.id)) {
          results.push({ status: 'rejected', reason: refused.get(entry.id) });
        } else {
          results.push({ status: 'fulfilled', value: await this.withMountedRoots(access, listings.get(entry.id) ?? [], opts) });
        }
      }
    }

    return results;
  }

  /**
   * The children of many directories, in one store read where the store can. A directory with none
   * is absent. Without the store's batched form each is listed alone, and one that fails is put in
   * `refused`.
   */
  private async childrenOf<T extends NodeAttrs>(ids: NodeId[], refused: Map<NodeId, unknown>): Promise<Map<NodeId, NodeChildEntry<T>[]>> {
    if (this.store.getChildrenMany) {
      return await this.store.getChildrenMany<T>(ids);
    }

    const listings = new Map<NodeId, NodeChildEntry<T>[]>();
    for (const id of ids) {
      try {
        listings.set(id, await this.store.getChildren<T>(id));
      } catch (error) {
        refused.set(id, error);
      }
    }
    return listings;
  }

  /**
   * Listings with each entry's `childCount` cut to the children the caller may read, all of them
   * at once, unless `opts.all` asks for every child.
   */
  private async withReadableCounts<T extends NodeAttrs>(
    access: Access,
    listings: NodeChildEntry<T>[][],
    opts?: ChildCountOptions,
  ): Promise<NodeChildEntry<T>[][]> {
    if (opts?.all || bypassesAccess(access)) return listings;

    const parents = listings.flat().filter((child) => child.childCount > 0).map((child) => child.node.id);
    if (parents.length === 0) return listings;

    const counts = await this.readableChildCounts(access, parents);
    return listings.map((listing) => listing.map((child) => child.childCount > 0 ? { ...child, childCount: counts.get(child.node.id) ?? 0 } : child));
  }

  /**
   * How many children of each of `parentIds` the caller may read; a parent with none is absent. In
   * one read where the store counts them itself, otherwise from the parents' edges and the
   * children's access columns.
   */
  private async readableChildCounts(access: Access, parentIds: NodeId[]): Promise<Map<NodeId, number>> {
    if (this.store.countReadableChildren) return await this.store.countReadableChildren(access, parentIds);

    const counts = new Map<NodeId, number>();
    for (const [id, links] of await this.readableLinks(access, await this.childLinksFor(parentIds))) {
      if (links.length > 0) counts.set(id, links.length);
    }
    return counts;
  }

  /** Child edges without those to children the caller may not read, judged by one read of their access columns. */
  private async readableLinks(access: Access, links: Map<NodeId, NodeChild[]>): Promise<Map<NodeId, NodeChild[]>> {
    if (bypassesAccess(access)) return links;

    const owners = await this.ownershipOf([...links.values()].flat().map((link) => link.id));
    const readable = (link: NodeChild) => {
      const owner = owners.get(link.id);
      return owner !== undefined && verifyAccess(access, owner, 'r');
    };
    return new Map([...links].map(([id, children]) => [id, children.filter(readable)]));
  }

  /**
   * A listing with each child that has something mounted on it shown as the mounted root, or as the
   * mount point itself, with no children, where that root cannot be read: its storage is away, say,
   * or closed to the caller. An entry is never left out, since a short page ends a listing.
   */
  private async withMountedRoots<T extends NodeAttrs>(
    access: Access,
    listing: NodeChildEntry<T>[],
    opts?: NodeResolveOptions & ChildCountOptions,
  ): Promise<NodeChildEntry<T>[]> {
    return await Promise.all(listing.map(async (child) => {
      const mount = this.mountpoints.find((m) => m.point.id === child.node.id);
      if (!mount) return child;

      try {
        const node = await mount.vfs.get<T>(access, '/', opts);
        return { ...child, node, childCount: await mount.vfs.childCount(access, '/', opts).catch(() => 0) };
      } catch {
        return { ...child, childCount: 0 };
      }
    }));
  }

  /** Child edges for many nodes, batched when the store can do it. */
  private async childLinksFor(ids: NodeId[]): Promise<Map<NodeId, NodeChild[]>> {
    if (this.store.getChildLinksMany) {
      return await this.store.getChildLinksMany(ids);
    }

    const links = new Map<NodeId, NodeChild[]>();
    for (const id of ids) {
      // Only a store without the batched form comes here — the filesystem and command
      // stores, whose ids are encoded paths. Handed another store's id, they fail to find it
      // or fail to decode it; either way that id has no children here, which is all the
      // answer says.
      const children = await this.store.getChildLinks(id).catch(() => [] as NodeChild[]);
      links.set(id, children);
    }
    return links;
  }

  async childCount(
    access: Access,
    ref: NodeReference,
    opts?: NodeResolveOptions & ChildCountOptions,
  ): Promise<number> {
    const entry = await this.resolveEntry(access, ref, opts);

    if (entry.vfs === this) {
      const node = await this.entryNode(entry);
      assertAccess(access, node, 'r');

      if (opts?.all || bypassesAccess(access)) return await this.store.countChildren(entry.id);
      return (await this.readableChildCounts(access, [entry.id])).get(entry.id) ?? 0;
    }

    return await entry.vfs.childCount(access, entry, opts);
  }

  /**
   * Fetch many nodes by id, access-filtered, across this VFS and its mounts.
   *
   * Rows carry no hierarchy (see NodeStore.getNodes). Nodes the caller cannot
   * read or reach (execute on every ancestor of some path to them), or that do
   * not exist, are simply absent from the map.
   */
  async getNodesByIds<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    ids: NodeId[],
  ): Promise<Map<NodeId, Node<T>>> {
    const result = new Map<NodeId, Node<T>>();
    if (ids.length === 0) return result;

    const pending = new Set(ids);

    if (this.store.getNodes) {
      const readable: Node<T>[] = [];
      for (const [id, node] of await this.store.getNodes<T>([...pending])) {
        pending.delete(id);
        if (verifyAccess(access, node.props, 'r')) readable.push(shownTo(access, node));
      }
      const reachable = await this.reachableIds(access, readable.map((node) => node.id));
      for (const node of readable) if (reachable.has(node.id)) result.set(node.id, node);
    }

    for (const mount of this.mountpoints) {
      if (pending.size === 0) break;
      const found = await mount.vfs.getNodesByIds<T>(access, [...pending]);
      const reachable = found.size === 0 || await this.mountReachable(access, mount);
      for (const [id, node] of found) {
        pending.delete(id);
        if (reachable) result.set(id, node);
      }
    }

    return result;
  }

  /** `resolveIdEntries` without the parent ids. */
  async resolveIdPaths(access: Access, ids: NodeId[]): Promise<Map<NodeId, string[]>> {
    const entries = await this.resolveIdEntries(access, ids);
    return new Map([...entries].map(([id, list]) => [id, list.map((entry) => entry.path)]));
  }

  async resolveIdEntries(access: Access, ids: NodeId[]): Promise<Map<NodeId, ResolvedPath[]>> {
    const result = new Map<NodeId, ResolvedPath[]>();
    if (ids.length === 0) return result;

    const pending = new Set(ids);

    // Only the paths the caller could have walked; an id held here with none of those is still
    // this store's, so it is not looked for in the mounts either.
    const { open, held } = await this.pathsIn(access, [...pending]);
    for (const [id, resolved] of open) result.set(id, resolved);
    for (const id of held) pending.delete(id);

    // Whatever the root store couldn't location may live in a mount.
    for (const mount of this.mountpoints) {
      if (pending.size === 0) break;
      const mounted = await mount.vfs.resolveIdEntries(access, [...pending]);
      const reachable = mounted.size === 0 || await this.mountReachable(access, mount);
      for (const [id, entries] of mounted) {
        if (reachable) result.set(id, entries.map((entry) => ({ ...entry, path: join(mount.point.vfsAbsPath, entry.path) })));
        pending.delete(id);
      }
    }

    return result;
  }

  async getParentLinksByIds(access: Access, ids: NodeId[]): Promise<Map<NodeId, ParentLink[]>> {
    const result = new Map<NodeId, ParentLink[]>();
    if (ids.length === 0) return result;

    const pending = new Set(ids);

    const found = new Map<NodeId, ParentLink[]>();
    if (this.store.getParentLinksMany) {
      for (const [id, links] of await this.store.getParentLinksMany([...pending])) {
        if (links.length > 0) found.set(id, links);
      }
    } else if (this.store.getParentLinks) {
      for (const id of [...pending]) {
        const links = await this.store.getParentLinks(id);
        if (links.length > 0) found.set(id, links);
      }
    }

    // A link is only as visible as its parent: one the caller could walk to and pass through.
    // An administrator passes through every parent the store links, so only others are checked.
    // The id is this store's either way, so it is not looked for in the mounts.
    const parents = new Set<NodeId>();
    for (const links of found.values()) for (const link of links) parents.add(link.parentId);
    const open = bypassesAccess(access) ? parents : await this.reachableIds(access, [...parents], 'x');
    for (const [id, links] of found) {
      pending.delete(id);
      const visible = links.filter((link) => open.has(link.parentId));
      if (visible.length > 0) result.set(id, visible);
    }

    // Whatever the root store doesn't hold may live in a mount. The parent id
    // is the mount's own, which is what the caller asked for — only paths need
    // the mount point prefixed, and this returns none.
    for (const mount of this.mountpoints) {
      if (pending.size === 0) break;
      const found = await mount.vfs.getParentLinksByIds(access, [...pending]);
      const reachable = found.size === 0 || await this.mountReachable(access, mount);
      for (const [id, links] of found) {
        if (reachable) result.set(id, links);
        pending.delete(id);
      }
    }

    return result;
  }

  async getChildLinksByIds(access: Access, ids: NodeId[]): Promise<Map<NodeId, NodeChild[]>> {
    const result = new Map<NodeId, NodeChild[]>();
    const pending = new Set(ids);
    // Two passes over the whole mount tree. First every store that can say which ids it holds
    // answers exactly those — a leaf with no children — so they go no further. Only then do the
    // stores that cannot (filesystem, command: their ids are encoded paths) try what is left,
    // one at a time. In one pass mount order would decide, and a filesystem mount ahead of the
    // data store would be asked, and refuse, every id the data store holds.
    if (pending.size > 0) await this.claimChildLinks(access, pending, result, false);
    if (pending.size > 0) await this.claimChildLinks(access, pending, result, true);

    // A listing needs the directory readable and reachable, as `children` does by path.
    const visible = await this.visibleIds(access, [...result.keys()]);
    for (const id of [...result.keys()]) if (!visible.has(id)) result.delete(id);
    return result;
  }

  /** One pass of `getChildLinksByIds` over this VFS and its mounts: the stores that know their ids, or (`blind`) the ones that do not. */
  private async claimChildLinks(access: Access, pending: Set<NodeId>, result: Map<NodeId, NodeChild[]>, blind: boolean): Promise<void> {
    const claim = (links: Map<NodeId, NodeChild[]>) => {
      for (const [id, children] of links) {
        if (!pending.has(id)) continue;
        result.set(id, children);
        pending.delete(id);
      }
    };
    const knowsItsIds = this.store.getChildLinksMany !== undefined || this.store.getParentLinksMany !== undefined;

    if (!blind && knowsItsIds) {
      if (this.store.getChildLinksMany) {
        claim(new Map([...await this.store.getChildLinksMany([...pending])].filter(([, children]) => children.length > 0)));
      }
      if (pending.size > 0 && this.store.getParentLinksMany) {
        const held = [...(await this.store.getParentLinksMany([...pending])).keys()];
        claim(this.store.getChildLinksMany ? new Map(held.map((id) => [id, []])) : await this.childLinksFor(held));
      }
    } else if (blind && !knowsItsIds) {
      claim(new Map([...await this.childLinksFor([...pending])].filter(([, children]) => children.length > 0)));
    }

    for (const mount of this.mountpoints) {
      if (pending.size === 0) return;
      if (mount.vfs instanceof LocalNodeVFS) await mount.vfs.claimChildLinks(access, pending, result, blind);
      else if (blind) claim(await mount.vfs.getChildLinksByIds(access, [...pending]));
    }
  }

  async resolveId(
    access: Access,
    id: NodeId,
  ): Promise<NodeEntry[]> {
    try {
      // A path inside a trash is not offered, as `pathsIn` does not offer one.
      return (await this.walkId(access, id)).filter((entry) => !isTrashPath(entry.absPath));
    } catch (error) {
      // Node not found in root store, recursively check mounted VFS instances
      for (const mount of this.mountpoints) {
        let entries: NodeEntry[];
        try {
          // Use resolveId to recursively search through sub-mounts
          entries = await mount.vfs.resolveId(access, id);
        } catch {
          // Not in this mount, continue to next
          continue;
        }

        // Found; whether the caller may follow a path to it is up to the mount point's ancestors.
        if (!(await this.mountReachable(access, mount))) return [];
        return entries.map((e) => ({
          ...e,
          absPath: join(mount.point.vfsAbsPath, e.absPath),
        }));
      }
      // Node not found anywhere, re-throw the original error
      throw error;
    }
  }

  /**
   * Every path to `id` in this store alone, walking parent edges up to the root and keeping only
   * those whose every directory grants `access` execute — the rule a path walk enforces on the way
   * down. Throws when the store does not hold `id`.
   */
  private async walkId(access: Access, id: NodeId): Promise<NodeEntry[]> {
    if (id === this.rootId) {
      return [
        {
          id,
          vfs: this,
          vfsAbsPath: '/',
          absPath: '/',
        },
      ];
    }

    if (!(await this.store.exists(id))) {
      throw new Error('not present on this VFS');
    }

    // Only the (parent, name) edges are needed, and a store that indexes them
    // answers without reading a parent node at all.
    const links = this.store.getParentLinks ? await this.store.getParentLinks(id) : (await Promise.all(
      (await this.store.getParents(id)).map(async (parent) =>
        (await this.store.getChildLinks(parent.id, { childId: id }))
          .map((child) => ({ parentId: parent.id, name: child.name }))
      ),
    )).flat();

    // Group by parent so each one is resolved once even when a node is
    // hard-linked under several names in the same directory.
    const byParent = new Map<NodeId, string[]>();
    for (const link of links) {
      const names = byParent.get(link.parentId);
      if (names) names.push(link.name);
      else byParent.set(link.parentId, [link.name]);
    }

    return (await Promise.all(
      [...byParent].map(async ([parentId, names]) => {
        if (!bypassesAccess(access)) {
          const parent = await this.store.getNode(parentId).catch(() => undefined);
          if (!parent || !verifyAccess(access, parent.props, 'x')) return [];
        }

        const entries: NodeEntry[] = [];
        for (const e of await this.walkId(access, parentId)) {
          for (const name of names) {
            entries.push({
              id: id,
              vfs: this,
              vfsAbsPath: join(e.vfsAbsPath, name),
              absPath: join(e.absPath, name),
            });
          }
        }

        return entries;
      }),
    )).flat();
  }

  async exists(
    access: Access,
    ref: NodeReference,
    opts?: NodeResolveOptions,
  ): Promise<boolean> {
    try {
      const entry = await this.resolveEntry(access, ref, opts);

      // Resolving the path has already asserted execute on every directory above it.
      if (entry.vfs === this) {
        return await this.store.exists(entry.id);
      }

      return await entry.vfs.exists(access, entry, opts);
    } catch (error) {
      if (error instanceof NodeNotFoundError) {
        return false;
      }
      throw error;
    }
  }

  async ensure<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    type: NodeType,
    parentRef: NodeReference,
    name: string,
    opts?: NodeResolveOptions & {
      props?: Partial<NodePropsCreate>;
      attrs?: T;
    },
  ): Promise<Node<T>> {
    return this.create<T>(access, type, parentRef, name, {
      ...opts,
      ensure: true,
    });
  }

  /**
   * Registry routing opts. The storage tier is a node prop, but registries
   * receive the attrs bag as `opts` and route via `tierOf`; merge `props.tier`
   * into it.
   */
  private tierOpts(node: Node): NodeAttrs {
    return { ...node.attrs, tier: node.props.tier };
  }

  async create<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    type: NodeType,
    parentRef: NodeReference,
    name: string,
    opts?: NodeResolveOptions & {
      props?: Partial<NodePropsCreate>;
      attrs?: T;
      ensure?: boolean;
    },
  ): Promise<Node<T>> {
    const entry = await this.resolveEntry(access, parentRef, { ...opts, write: true });

    this.assertMountWritable(entry);

    if (entry.vfs !== this) {
      return await entry.vfs.create<T>(access, type, entry, name, opts);
    }

    assertEntryName(name);
    const newNodePath = join(entry.vfsAbsPath, name);

    // `ensure` is nearly always a hit — a caller making sure the directory it
    // writes into on every pass is still there. Answer that from a plain read
    // rather than opening a transaction and taking the parent's lock to do the
    // same read inside it.
    const existing = opts?.ensure ? await this.getIfPresent<T>(access, newNodePath) : undefined;
    if (existing) return existing;

    const spec: NodeTreeSpec<T> = { type, name, props: opts?.props, attrs: opts?.attrs };

    try {
      const [created] = await this.createTreeAt<T>(access, entry, [spec]);
      return created as Node<T>;
    } catch (error) {
      // A concurrent creator won the window the fast path above leaves open.
      // `ensure` promises the node is there, not that this call is what put it
      // there.
      if (opts?.ensure && error instanceof NodeAlreadyExistsError) {
        const raced = await this.getIfPresent<T>(access, newNodePath);
        if (raced) return raced;
      }

      throw error;
    }
  }

  /**
   * Create a whole subtree under one existing parent, as one transaction: one
   * commit, one walk down the path and one pooled connection, however many
   * nodes the spec holds.
   *
   * Only `parentRef` is locked, and that is enough: every other parent in the
   * spec is created inside this transaction, so nothing outside it can name a
   * child under one before it commits.
   *
   * Events are delivered after the commit, so a subscriber that reacts to the
   * root node's `created` event never sees the subtree half-written.
   *
   * How much of it survives a failure part-way is the store's to say: a name
   * already taken takes the whole subtree with it on PgStore, while a store
   * with no real transaction (`NO_OP_TRANSACTION`) keeps whatever landed first.
   *
   * @returns the created top-level nodes, in spec order.
   */
  async createTree<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    parentRef: NodeReference,
    specs: NodeTreeSpec<T>[],
    opts?: NodeResolveOptions,
  ): Promise<Node<T>[]> {
    const entry = await this.resolveEntry(access, parentRef, { ...opts, write: true });

    this.assertMountWritable(entry);

    if (entry.vfs !== this) {
      return await entry.vfs.createTree<T>(access, entry, specs, opts);
    }

    return await this.createTreeAt<T>(access, entry, specs);
  }

  /** `createTree` with the parent already resolved and known to be ours; `id` is a single node's own, when it is to have one. */
  private async createTreeAt<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    entry: NodeEntry,
    specs: NodeTreeSpec<T>[],
    id?: NodeId,
  ): Promise<Node<T>[]> {
    if (!this.store.createNode) {
      throw new NodeInvalidOperationError('create is not supported on this system backend');
    }

    if (specs.length === 0) return [];
    assertSpecNames(specs);

    return await this.withTransaction([entry.id], async (mut) => {
      const parent = await this.entryNode(entry, mut.tx);

      return await this.createChildren<T>(access, mut, entry, parent, specs, await this.fileOwner(parent, mut.tx), id);
    });
  }

  /**
   * The owner of the file `node` is, or else of the nearest file above it on any of its paths;
   * undefined when it is under no file.
   */
  private async fileOwner(node: Node, tx: Transaction): Promise<UserId | undefined> {
    if (node.type === NODE_TYPE_FILE) return node.props.uid;
    // A store mirroring a host folder holds nothing under a file.
    if (node.id === this.rootId || this.store.pathAddressed) return undefined;

    // Each path lists its ancestors from the root down, so the nearest file is the last one.
    // They are read, not locked: every node made would otherwise lock the root and each folder
    // down to its parent, and writers under one folder would wait on each other, and deadlock.
    const nearest = async (ancestors: NodeId[]): Promise<Node | undefined> => {
      const nodes = this.store.getNodes
        ? await this.store.getNodes(ancestors, tx, { lock: false })
        : new Map(await Promise.all(ancestors.map(async (id) => [id, await this.store.getNode(id, tx)] as const)));
      return ancestors.map((id) => nodes.get(id)).findLast((ancestor) => ancestor?.type === NODE_TYPE_FILE);
    };
    if (this.store.resolvePaths) {
      for (const path of (await this.store.resolvePaths([node.id], tx)).get(node.id) ?? []) {
        const file = await nearest(path.ancestors);
        if (file) return file.props.uid;
      }
      return undefined;
    }
    for (const parent of await this.store.getParents(node.id, tx)) {
      const owner = await this.fileOwner(parent, tx);
      if (owner !== undefined) return owner;
    }
    return undefined;
  }

  /**
   * One level of a `createTree`, then its own children. Depth first, in order. `fileOwner` is
   * the owner of the file the parent is or sits under (`fileOwner()`), undefined when there is none,
   * and `id` the id a single node is to have.
   */
  private async createChildren<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    mut: Mutation,
    parentEntry: NodeEntry,
    parent: Node,
    specs: NodeTreeSpec<T>[],
    fileOwner: UserId | undefined,
    id?: NodeId,
  ): Promise<Node<T>[]> {
    // Write and execute on the directory being written into, at every level.
    // The deeper ones cost nothing to check: the node was just returned by the
    // create above it.
    assertAccess(access, parent, 'w');
    assertAccess(access, parent, 'x');

    const planned = specs.map((given) => {
      const list = given.props?.softlink ? undefined : listFor(parent, given.type);
      const spec = list === undefined ? given : { ...given, attrs: { [VISITOR_ATTRS_ATTR]: list, ...given.attrs } as unknown as T };
      const path = join(parentEntry.vfsAbsPath, spec.name);

      // Owned by its creator — or, under a file, by that file's owner: the thumbnails, metadata and
      // faces the pipeline adds to someone's photo are theirs, whoever ran the step, so whoever
      // owns the photo reads them whatever its group. Grouped with the node it is created in —
      // Linux's setgid directory, for every node, since here any node can hold children. A family
      // album's uploads and the faces, thumbnails and metadata the pipeline adds under them stay in
      // the album's group whoever made them, and a private area's stay in its owner's. Others see it only as far as
      // they could see the parent. The parent's access list comes along, the way a Linux default
      // ACL does, so a person, group or share link granted the album sees what is added to it.
      // An administrator's access that creates in someone's name (`Access.creator`) records the
      // node as created by them. In a scratch directory, sticky and everyone's to write (`/tmp`),
      // the node is its creator's alone instead: 0700, in their own group, with no access list.
      // In a hidden directory the node is hidden too, whatever mode it is made with, and stays so
      // wherever it is moved; a softlink has the access its target calls for (`matchLinkAccess`), and
      // what someone else keeps under a file, a comment, is hidden with the file and not by itself,
      // since the file's owner could not show it again.
      const scratch = (parent.props.mode & (MODE_STICKY | 0o002)) === (MODE_STICKY | 0o002);
      const gid = scratch ? access.gid : parent.props.gid;
      const isStored = spec.type === NODE_TYPE_FILE && !spec.props?.softlink && !this.store.pathAddressed;
      const tier = isStored ? tierOfNew(join(parentEntry.absPath || parentEntry.vfsAbsPath, spec.name), spec.attrs) : undefined;
      const props: NodePropsCreate = storedProps({
        ...(tier ? { tier } : {}),
        mode: (scratch ? 0o700 : modeUnder(parent.props.mode)) & ~(access.umask ?? 0),
        uid: scratch ? access.uid : fileOwner ?? access.uid,
        gid,
        ...(!scratch && parent.props.acl?.length ? { acl: parent.props.acl } : {}),
        ...(access.creator !== undefined && isAdmin(access) ? { birthtime: { uid: access.creator, timestamp: Date.now() } } : {}),
        ...spec.props,
      });
      if (isHiddenMode(parent.props.mode) && !props.softlink && (fileOwner === undefined || props.uid === fileOwner)) props.mode |= MODE_HIDDEN;
      // No visitor reads the comments on a node that keeps what is said of it.
      if (!props.softlink && isKeptComment({ ...parent, name: basename(parentEntry.vfsAbsPath) }, { ...spec, props })) Object.assign(props, keptChange(props));
      assertOwnershipAllowed(access, path, { uid: access.uid, gid }, spec.props);
      assertModeAllowed(access, path, { uid: access.uid, mode: props.mode }, spec.props);
      assertIdentityCreatable(access, path, spec.type);
      assertAdminAttrsUnchanged(access, { id: path, attrs: {} }, spec.attrs);
      this.declareWrite(mut, spec.type);
      return { spec, path, props };
    });

    // Node, attrs and the edge naming it under the parent in one store call — every sibling in
    // one where the store can. A name collision comes back from the store's own uniqueness
    // constraint, so nothing reads the parent's children first.
    const nodes: Node<T>[] = [];
    if (planned.length > 1 && this.store.createNodes) {
      nodes.push(
        ...await this.store.createNodes<T>(access.uid, parent.id, planned.map(({ spec, props }) => ({ type: spec.type, name: spec.name, props, attrs: spec.attrs })), mut.tx),
      );
    } else {
      for (const { spec, props } of planned) nodes.push(await this.store.createNode!<T>(access.uid, spec.type, parent.id, spec.name, props, spec.attrs, mut.tx, id));
    }

    for (const [i, { spec, path }] of planned.entries()) {
      const node = nodes[i];

      // Physical storage once the node is committed, so a name that lost the
      // race, or a subtree rolled back part-way, leaves no orphaned bytes behind.
      const reg = this.regs[spec.type as keyof VfsRegistries];
      if (reg) {
        const id = this.store.pathAddressed ? path : node.id;
        mut.afterCommit(async () => {
          try {
            await reg.touch(id, this.tierOpts(node) as any);
          } catch (error) {
            if (!(error instanceof NodeNotSupportedError)) {
              logger.error('resource touch failed on create', { error, nodeId: node.id });
            }
          }
        });
      }

      mut.emit('created', path, node, undefined, access.uid);
      mut.audit(access, { op: 'create', node, path });
      // The parent, not the child: `child-attached` is a fact about the container,
      // as `child-detached` is. The child's own `created` event carries the child.
      mut.emit('child-attached', parentEntry.vfsAbsPath, parent, undefined, access.uid);

      if (spec.children?.length) {
        const childEntry: NodeEntry = {
          id: node.id,
          vfs: this,
          vfsAbsPath: path,
          absPath: join(parentEntry.absPath || parentEntry.vfsAbsPath, spec.name),
        };

        await this.createChildren(access, mut, childEntry, node, spec.children as NodeTreeSpec<T>[], node.type === NODE_TYPE_FILE ? node.props.uid : fileOwner);
      }
    }

    return nodes;
  }

  async writeTree(
    access: Access,
    ref: NodeReference,
    entries: AsyncIterable<TreeEntry>,
    opts?: NodeResolveOptions & { written?: (files: number) => void | Promise<void> },
  ): Promise<number> {
    const entry = await this.resolveEntry(access, ref, { ...opts, write: true });

    this.assertMountWritable(entry);

    if (entry.vfs !== this) {
      return await entry.vfs.writeTree(access, entry, entries, opts);
    }

    const dir = await this.entryNode(entry);
    if (dir.type !== NODE_TYPE_DIRECTORY) throw new NodeInvalidOperationError(`'${entry.absPath || entry.vfsAbsPath}' is not a directory`);

    const mounted = this.mountpoints.some((m) => isPathWithin(m.point.vfsAbsPath, entry.vfsAbsPath));
    if (!this.store.writeTree || !bypassesAccess(access) || mounted || isHiddenMode(dir.props.mode) || dir.attrs[VISITOR_ATTRS_ATTR] !== undefined) {
      return await this.writeTreeByNode(access, entry.vfsAbsPath, entries, opts?.written);
    }

    const { files, created } = await this.store.writeTree(access.uid, entry.id, entries, opts?.written);
    if (created.length > 0) {
      await this.withTransaction([entry.id], async (mut) => {
        const children = new Map((await this.store.getChildren(entry.id, undefined, mut.tx)).map((child) => [child.name, child.node]));
        for (const name of created) {
          const node = children.get(name);
          if (!node) continue;
          const path = join(entry.vfsAbsPath, name);
          this.declareWrite(mut, node.type);
          mut.emit('created', path, node, undefined, access.uid);
          mut.audit(access, { op: 'create', node, path });
        }
        mut.emit('child-attached', entry.vfsAbsPath, dir, undefined, access.uid);
      });
    }
    return files;
  }

  /**
   * `writeTree` through this VFS's own calls, each checked and announced. Up to
   * `WRITE_TREE_CONCURRENCY` files are written at once, and a directory is made once, by whichever
   * entry reaches it first. A failed write fails the whole once the others under way have ended.
   */
  private async writeTreeByNode(
    access: Access,
    dir: NodePath,
    entries: AsyncIterable<TreeEntry>,
    written?: (files: number) => void | Promise<void>,
  ): Promise<number> {
    const parentOf = (path: string): string => dirname(path) === '.' ? '' : dirname(path);
    const made = new Map<string, Promise<Node | undefined>>([['', Promise.resolve(undefined)]]);
    const ensureDir = (path: string): Promise<Node | undefined> => {
      let making = made.get(path);
      if (!making) {
        making = ensureDir(parentOf(path)).then(() => this.ensure(access, NODE_TYPE_DIRECTORY, join(dir, parentOf(path)), basename(path), { props: { mode: 0o755 } }));
        made.set(path, making);
      }
      return making;
    };
    const writeFile = async (path: string, bytes: Uint8Array, mode: number): Promise<void> => {
      const parent = join(dir, parentOf(path));
      const name = basename(path);
      const attrs: FileAttrs = { name, mimetype: await getMimeFromExt(name), size: bytes.length };
      await this.create<FileAttrs>(access, NODE_TYPE_FILE, parent, name, { props: { mode }, attrs });
      const handle = await this.open(access, join(parent, name), { mode: 'w' });
      try {
        await handle.write(bytes);
      } finally {
        await handle.close();
      }
    };

    let files = 0;
    const writing = new Set<Promise<void>>();
    let failed: { error: unknown } | undefined;
    try {
      for await (const entry of entries) {
        if (failed) break;
        if (!entry.path.split('/').every(isEntryName)) {
          throw new NodeInvalidOperationError(`not a path within the directory: ${entry.path}`);
        }
        if (entry.type === 'directory') {
          const made = await ensureDir(entry.path);
          await this.update(access, join(dir, entry.path), { props: { mode: entry.mode | ((made?.props.mode ?? 0) & MODE_HIDDEN) } });
          continue;
        }
        const done = (async () => {
          await ensureDir(parentOf(entry.path));
          await writeFile(entry.path, entry.bytes, entry.mode);
          files++;
          await written?.(files);
        })().catch((error) => {
          failed ??= { error };
        }).finally(() => writing.delete(done));
        writing.add(done);
        while (writing.size >= WRITE_TREE_CONCURRENCY) await Promise.race(writing);
      }
    } finally {
      await Promise.all(writing);
    }
    if (failed) throw failed.error;
    return files;
  }

  /** `get`, but a missing node is `undefined` rather than a throw. */
  private async getIfPresent<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    path: NodePath,
  ): Promise<Node<T> | undefined> {
    try {
      return await this.get<T>(access, path, { readlink: true });
    } catch (error) {
      if (error instanceof NodeNotFoundError) return undefined;
      throw error;
    }
  }

  async update<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    ref: NodeReference,
    opts?: NodeResolveOptions & {
      props?: NodePropsUpdate;
      attrs?: NodeAttrsUpdate<T>;
    },
  ): Promise<Node<T>> {
    const entry = await this.resolveEntry(access, ref, { ...opts, write: true });

    this.assertMountWritable(entry);

    if (entry.vfs === this) {
      if (!this.store.updateNode) {
        throw new NodeInvalidOperationError('update is not supported on this system backend');
      }

      // Lock the node being updated
      return await this.withTransaction([entry.id], async (mut) => {
        const previousNode = await this.entryNode<T>(entry, mut.tx);
        const props = opts?.props && storedProps(opts.props);
        this.assertUpdatable(access, previousNode, props, opts?.attrs);
        const written = await this.withTier(mut, previousNode, props, opts?.attrs);
        this.declareWrite(mut, previousNode.type);

        const updatedNode = await this.store.updateNode!<T>(access.uid, entry.id, written, opts?.attrs, mut.tx);

        this.updated(access, mut, entry, previousNode, updatedNode, opts?.attrs);

        return updatedNode;
      });
    }

    return await entry.vfs.update<T>(access, entry, opts);
  }

  async updateMany<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    refs: NodeReference[],
    opts: UpdateManyOptions<T> = {},
  ): Promise<PromiseSettledResult<Node<T>>[]> {
    return await this.byOwner(access, refs, { ...opts, write: true }, (entry) => this.assertMountWritable(entry), (vfs, entries) => {
      if (vfs !== this) return vfs.updateMany<T>(access, entries, opts);
      const { accessFixed } = this.store;
      if (accessFixed !== undefined && ACCESS_PROPS.some((key) => opts.props?.[key] !== undefined)) {
        return Promise.resolve(entries.map(() => ({ status: 'rejected', reason: new Error(accessFixed) })));
      }
      return this.updateBatches<T>(access, entries, opts);
    });
  }

  async updateEach<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    changes: NodeChange<T>[],
    opts: { signal?: AbortSignal } = {},
  ): Promise<PromiseSettledResult<Node<T>>[]> {
    const results: PromiseSettledResult<Node<T>>[] = new Array(changes.length);
    const owners = new Map<NodeVFS, { index: number; entry: NodeEntry; change: NodeChange<T> }[]>();
    const plain = await this.plainEntries(access, changes.map((change) => ({ ref: change.ref, opts: { ...change, write: true } })));

    for (const [index, change] of changes.entries()) {
      try {
        const entry = plain[index] ?? await this.resolveEntry(access, change.ref, { ...change, write: true });
        this.assertMountWritable(entry);
        owners.set(entry.vfs, [...owners.get(entry.vfs) ?? [], { index, entry, change }]);
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }

    for (const [vfs, items] of owners) {
      const settled = vfs === this
        ? await this.updateEachBatches<T>(access, items, opts)
        : await vfs.updateEach<T>(access, items.map(({ entry, change }) => ({ ref: entry, props: change.props, attrs: change.attrs, guard: change.guard })), opts);
      items.forEach((item, i) => {
        results[item.index] = settled[i];
      });
    }

    return results;
  }

  /**
   * The entries of the paths among `refs` that a batch can find: those sharing a directory with
   * another, each directory resolved once and its named children read together — the edges in one
   * read and their nodes in another, here or in the VFS mounted there. Only a plain node is
   * answered: a path through `!`, onto a mount point or a softlink to follow, under a directory
   * the caller may not search, or not there, is left undefined, as is every other ref, for
   * `resolveEntry` to resolve and to refuse as it does.
   */
  private async plainEntries(access: Access, refs: { ref: NodeReference; opts?: NodeResolveOptions }[]): Promise<(NodeEntry | undefined)[]> {
    const entries: (NodeEntry | undefined)[] = new Array(refs.length);
    const dirs = new Map<string, { dir: NodePath; follow: boolean; readlink: boolean; write: boolean; items: { index: number; name: string }[] }>();
    for (const [index, { ref, opts }] of refs.entries()) {
      if (typeof ref !== 'string' || ref.startsWith('!') || opts?.readmount) continue;
      const path = this.normalizePath(ref);
      if (path === '/') continue;
      const follow = opts?.follow !== false;
      const readlink = opts?.readlink ?? false;
      const write = opts?.write ?? false;
      const key = `${follow}\0${readlink}\0${write}\0${dirname(path)}`;
      const group = dirs.get(key) ?? { dir: dirname(path), follow, readlink, write, items: [] };
      group.items.push({ index, name: basename(path) });
      dirs.set(key, group);
    }

    const local: { parent: NodeEntry; group: { readlink: boolean; follow: boolean; items: { index: number; name: string }[] } }[] = [];
    for (const group of dirs.values()) {
      if (group.items.length < 2) continue;
      const parent = await this.resolvePath(access, group.dir, { follow: group.follow, write: group.write }).catch(() => undefined);
      if (!parent) continue;
      if (parent.vfs === this) {
        local.push({ parent, group });
        continue;
      }
      if (!(parent.vfs instanceof LocalNodeVFS)) continue;
      const found = await parent.vfs.plainEntries(
        access,
        group.items.map((item) => ({ ref: join(parent.vfsAbsPath, item.name), opts: { follow: group.follow, readlink: group.readlink, write: group.write } })),
      );
      group.items.forEach((item, i) => {
        const entry = found[i];
        if (entry) entries[item.index] = { ...entry, absPath: join(parent.absPath, item.name) };
      });
    }
    if (local.length === 0) return entries;

    const edges = await this.namedEdges(local.flatMap(({ parent, group }) => group.items.map((item) => ({ parentId: parent.id, name: item.name }))));
    const nodes = await this.readNodes([...new Set([...local.map(({ parent }) => parent.id), ...edges.values()])]);
    for (const { parent, group } of local) {
      const dir = nodes.get(parent.id);
      if (!dir || !verifyAccess(access, dir.props, 'x')) continue;
      for (const item of group.items) {
        const id = edges.get(edgeKey(parent.id, item.name));
        const node = id === undefined ? undefined : nodes.get(id);
        if (!node || this.mountpoints.some((mount) => mount.point.id === id)) continue;
        if (node.props.softlink && group.follow && !group.readlink) continue;
        entries[item.index] = { id: node.id, vfs: this, vfsAbsPath: join(parent.vfsAbsPath, item.name), absPath: join(parent.absPath, item.name) };
      }
    }
    return entries;
  }

  /**
   * A batched operation over refs that may lie in several VFSs: each ref is resolved and handed,
   * with the others its node's VFS holds, to `run` — this VFS's own batch, or a mount's. A ref
   * that does not resolve, or that `check` refuses, fails in its own slot.
   *
   * @returns one result per ref, in order.
   */
  private async byOwner<R>(
    access: Access,
    refs: NodeReference[],
    opts: NodeResolveOptions | undefined,
    check: ((entry: NodeEntry) => void) | undefined,
    run: (vfs: NodeVFS, entries: NodeEntry[]) => Promise<PromiseSettledResult<R>[]>,
  ): Promise<PromiseSettledResult<R>[]> {
    const results: PromiseSettledResult<R>[] = new Array(refs.length);
    const owners = new Map<NodeVFS, { index: number; entry: NodeEntry }[]>();
    const plain = await this.plainEntries(access, refs.map((ref) => ({ ref, opts })));

    for (const [index, ref] of refs.entries()) {
      try {
        const entry = plain[index] ?? await this.resolveEntry(access, ref, opts);
        check?.(entry);

        const owned = owners.get(entry.vfs) ?? [];
        owned.push({ index, entry });
        owners.set(entry.vfs, owned);
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }

    for (const [vfs, owned] of owners) {
      const settled = await run(vfs, owned.map((item) => item.entry));
      owned.forEach((item, i) => {
        results[item.index] = settled[i];
      });
    }

    return results;
  }

  /** `updateMany` over entries of this VFS's own, one transaction per `WRITE_BATCH` of them. */
  private async updateBatches<T extends NodeAttrs>(
    access: Access,
    entries: NodeEntry[],
    opts: UpdateManyOptions<T>,
  ): Promise<PromiseSettledResult<Node<T>>[]> {
    const results: PromiseSettledResult<Node<T>>[] = new Array(entries.length);

    if (!this.store.updateNode) {
      const reason = new NodeInvalidOperationError('update is not supported on this system backend');
      return results.fill({ status: 'rejected', reason });
    }

    for (let start = 0; start < entries.length; start += WRITE_BATCH) {
      if (opts.signal?.aborted) {
        results.fill({ status: 'rejected', reason: opts.signal.reason }, start);
        break;
      }

      const batch = entries.slice(start, start + WRITE_BATCH);

      // Refusals are known before anything is written, so they stand whatever becomes of the rest.
      const refused = new Map<NodeId, unknown>();

      let written: Map<NodeId, Node<T>>;
      try {
        written = await this.withTransaction(batch.map((entry) => entry.id), (mut) => this.updateBatch<T>(access, mut, batch, opts, refused));
      } catch (error) {
        // Rolled back: nothing in the batch was written.
        written = new Map();
        for (const entry of batch) {
          if (!refused.has(entry.id)) refused.set(entry.id, error);
        }
      }

      batch.forEach((entry, i) => {
        const node = written.get(entry.id);
        results[start + i] = node ? { status: 'fulfilled', value: node } : { status: 'rejected', reason: refused.get(entry.id) };
      });
    }

    return results;
  }

  /**
   * One batch of `updateMany`, under its locks and in its transaction: `update`'s checks on every
   * node, then one store write for those that pass. A node that does not pass is put in
   * `refused` and left out; the rest are written and returned.
   *
   * A node reached by two entries (a hard link) is written once, and announced under the first.
   */
  private async updateBatch<T extends NodeAttrs>(
    access: Access,
    mut: Mutation,
    batch: NodeEntry[],
    opts: UpdateManyOptions<T>,
    refused: Map<NodeId, unknown>,
  ): Promise<Map<NodeId, Node<T>>> {
    const entries = new Map<NodeId, NodeEntry>();
    for (const entry of batch) {
      if (!entries.has(entry.id)) entries.set(entry.id, entry);
    }

    const previous = await this.readNodes<T>([...entries.keys()], mut.tx);
    const props = opts.props && storedProps(opts.props);

    // By the props written to them, which `withTier` makes differ.
    const accepted = new Map<NodePropsUpdate['tier'], { ids: NodeId[]; props?: NodePropsUpdate }>();
    for (const [id, entry] of entries) {
      try {
        const node = previous.get(id);
        if (!node) {
          throw this.entryMissing(entry);
        }

        this.assertUpdatable(access, node, props, opts.attrs);
        opts.guard?.(node);
        const own = await this.withTier(mut, node, props, opts.attrs);
        this.declareWrite(mut, node.type);
        const same = accepted.get(own?.tier);
        if (same) same.ids.push(id);
        else accepted.set(own?.tier, { ids: [id], props: own });
      } catch (error) {
        refused.set(id, error);
      }
    }

    const written = new Map<NodeId, Node<T>>();
    for (const { ids, props: own } of accepted.values()) {
      for (const [id, node] of await this.updateNodesIn<T>(mut, access.uid, ids, own, opts.attrs, refused)) written.set(id, node);
      for (const id of ids) {
        if (!written.has(id) && !refused.has(id)) {
          const entry = entries.get(id)!;
          refused.set(id, this.entryMissing(entry));
        }
      }
    }

    for (const [id, node] of written) {
      // The batched read carries no link count, and an update does not change it.
      const before = previous.get(id)!;
      const previousNode = { ...before, props: { ...before.props, count: node.props.count } };

      this.updated(access, mut, entries.get(id)!, previousNode, node, opts.attrs);
    }

    return written;
  }

  /**
   * Many nodes by id, in one read where the store can; inside a transaction, under its row locks.
   * An id with no node is absent.
   */
  private async readNodes<T extends NodeAttrs>(ids: NodeId[], tx?: Transaction): Promise<Map<NodeId, Node<T>>> {
    if (this.store.getNodes) {
      return await this.store.getNodes<T>(ids, tx);
    }

    const nodes = new Map<NodeId, Node<T>>();
    for (const id of ids) {
      try {
        nodes.set(id, await this.store.getNode<T>(id, tx));
      } catch (error) {
        if (!(error instanceof NodeNotFoundError)) throw error;
      }
    }
    return nodes;
  }

  /**
   * One store write for a batch's accepted nodes; a node that is gone is absent. Without the store's
   * batched form each node is written alone; those stores keep no transaction, so one node's
   * failure is that node's, put in `refused`, and the rest go on.
   */
  private async updateNodesIn<T extends NodeAttrs>(
    mut: Mutation,
    uid: UserId,
    ids: NodeId[],
    props: NodePropsUpdate | undefined,
    attrs: NodeAttrsUpdate<T> | undefined,
    refused: Map<NodeId, unknown>,
  ): Promise<Map<NodeId, Node<T>>> {
    if (ids.length === 0) {
      return new Map();
    }

    if (this.store.updateNodes) {
      return await this.store.updateNodes<T>(uid, ids, props, attrs, mut.tx);
    }

    const written = new Map<NodeId, Node<T>>();
    for (const id of ids) {
      try {
        written.set(id, await this.store.updateNode!<T>(uid, id, props, attrs, mut.tx));
      } catch (error) {
        refused.set(id, error);
      }
    }
    return written;
  }

  /**
   * `updateEach` over entries of this VFS's own, one transaction per batch. A batch is at most
   * `WRITE_BATCH` changes, and ends before a node it already changes, so a node's changes are made
   * in order.
   */
  private async updateEachBatches<T extends NodeAttrs>(
    access: Access,
    items: { entry: NodeEntry; change: NodeChange<T> }[],
    opts: { signal?: AbortSignal },
  ): Promise<PromiseSettledResult<Node<T>>[]> {
    const results: PromiseSettledResult<Node<T>>[] = new Array(items.length);

    if (!this.store.updateNode) {
      const reason = new NodeInvalidOperationError('update is not supported on this system backend');
      return results.fill({ status: 'rejected', reason });
    }

    for (let start = 0; start < items.length;) {
      if (opts.signal?.aborted) {
        results.fill({ status: 'rejected', reason: opts.signal.reason }, start);
        break;
      }

      const ids = new Set<NodeId>();
      let end = start;
      while (end < items.length && end - start < WRITE_BATCH && !ids.has(items[end].entry.id)) ids.add(items[end++].entry.id);
      const batch = items.slice(start, end);

      // Refusals are known before anything is written, so they stand whatever becomes of the rest.
      const refused = new Map<NodeId, unknown>();
      let written: Map<NodeId, Node<T>>;
      try {
        written = await this.withTransaction([...ids], (mut) => this.updateEachBatch<T>(access, mut, batch, refused));
      } catch (error) {
        // Rolled back: nothing in the batch was written.
        written = new Map();
        for (const id of ids) {
          if (!refused.has(id)) refused.set(id, error);
        }
      }

      batch.forEach(({ entry }, i) => {
        const node = written.get(entry.id);
        results[start + i] = node ? { status: 'fulfilled', value: node } : { status: 'rejected', reason: refused.get(entry.id) ?? this.entryMissing(entry) };
      });
      start = end;
    }

    return results;
  }

  /** One batch of `updateEach`, under its locks and in its transaction: `update`'s checks on every node, then one store write. */
  private async updateEachBatch<T extends NodeAttrs>(
    access: Access,
    mut: Mutation,
    batch: { entry: NodeEntry; change: NodeChange<T> }[],
    refused: Map<NodeId, unknown>,
  ): Promise<Map<NodeId, Node<T>>> {
    const previous = await this.readNodes<T>(batch.map(({ entry }) => entry.id), mut.tx);

    const accepted: NodeUpdate<T>[] = [];
    for (const { entry, change } of batch) {
      try {
        const node = previous.get(entry.id);
        if (!node) throw this.entryMissing(entry);
        const props = change.props && storedProps(change.props);
        this.assertUpdatable(access, node, props, change.attrs);
        change.guard?.(node);
        const own = await this.withTier(mut, node, props, change.attrs);
        this.declareWrite(mut, node.type);
        accepted.push({ id: entry.id, props: own, attrs: change.attrs });
      } catch (error) {
        refused.set(entry.id, error);
      }
    }

    const written = await this.writeEach<T>(mut, access.uid, accepted, (id, error) => refused.set(id, error));
    for (const { entry, change } of batch) {
      const node = written.get(entry.id);
      if (!node) continue;
      // The batched read carries no link count, and an update does not change it.
      const before = previous.get(entry.id)!;
      this.updated(access, mut, entry, { ...before, props: { ...before.props, count: node.props.count } }, node, change.attrs);
    }

    return written;
  }

  /**
   * One store write for many nodes, each with its own change; a node that is gone is absent.
   * Without the store's batched form each node is written alone, and one that fails is handed to
   * `refuse` while the rest go on.
   */
  private async writeEach<T extends NodeAttrs>(
    mut: Mutation,
    uid: UserId,
    changes: NodeUpdate<T>[],
    refuse: (id: NodeId, error: unknown) => void,
  ): Promise<Map<NodeId, Node<T>>> {
    if (changes.length === 0) return new Map();
    if (this.store.updateNodesEach) return await this.store.updateNodesEach<T>(uid, changes, mut.tx);

    const written = new Map<NodeId, Node<T>>();
    for (const change of changes) {
      try {
        written.set(change.id, await this.store.updateNode!<T>(uid, change.id, change.props, change.attrs, mut.tx));
      } catch (error) {
        refuse(change.id, error);
      }
    }
    return written;
  }

  /** What `update` asks of a node, read under its lock, before writing it. */
  private assertUpdatable(access: Access, node: Node, props?: NodePropsUpdate, attrs?: NodeAttrsUpdate): void {
    assertAccess(access, node, 'w');
    assertIdentityUnchanged(access, node, props, attrs);
    assertOwnerAttrsUnchanged(access, node, attrs);
    assertAdminAttrsUnchanged(access, node, attrs);
    assertOwnershipAllowed(access, node.id, node.props, props);
    assertModeAllowed(access, node.id, node.props, props);

    // An update never changes the storage tier: the bytes physically live on
    // their tier, so changing it alone strands them (`moveToTier` moves both).
    // Re-sending the identical value is a no-op so callers may resend props.
    if (props?.tier !== undefined && props.tier !== node.props.tier) {
      throw new NodeTierImmutableError(node.id);
    }
  }

  /**
   * The props an update writes: `props`, and for a file with content whose new `sourceId` or
   * `frozen` would have it looked for on another tier, the safe tier, where its bytes are put unless
   * they are there. So a version whose `frozen` mark is lifted stays with the originals, and a
   * rendition that is frozen, or no longer says what it was made from, comes to them, since nothing
   * makes it again. The update is refused when the content cannot be kept, or is being written on the
   * volatile tier; who is to write it from here on waits for the update's end. Called last of an
   * update's checks: a copy made for one that then fails takes room, and nothing reads it.
   */
  private async withTier(mut: Mutation, node: Node, props: NodePropsUpdate | undefined, attrs: NodeAttrsUpdate | undefined): Promise<NodePropsUpdate | undefined> {
    const reg = this.regs.file;
    if (!attrs || node.type !== NODE_TYPE_FILE || !(reg instanceof TieredFileRegistry) || this.store.pathAddressed) return props;
    const before = this.tierOpts(node);
    const after: NodeAttrs = { ...node.attrs, ...attrs, tier: node.props.tier };
    if (tierOf(before) === tierOf(after)) return props;
    // What is being written on the safe tier, without content yet as well, stays there
    if (tierOf(before) === 'safe' && this.contentChanges.isChanging(node.id)) return { ...props, tier: 'safe' };
    this.beginSwitch(mut, node.id);

    const { size, sha256, lostAt } = node.attrs as Partial<FileAttrs>;
    try {
      if (lostAt && !size) throw new Error('its bytes are gone, and it waits to be made again');
      if (!await reg.settleOnSafe(node.id, before, after, { size: Number(size ?? 0), sha256 })) return props;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new NodeInvalidOperationError(`the content of ${node.id} cannot be put with the originals, so it is not changed: ${reason}`);
    }
    mut.afterCommit(() => this.dropMoved(reg, node.id));
    return { ...props, tier: 'safe' };
  }

  /**
   * Begins the switch of the file `id` to another tier, until the end of the transaction of `mut`: who is to
   * write the file waits for that, and reads the node again. Refused for one that is being written.
   */
  private beginSwitch(mut: Mutation, id: NodeId): void {
    // Asked and begun in one go, so that no writer comes in between
    if (this.contentChanges.isChanging(id)) throw new NodeBytesHeldError('it is being written');
    mut.atEnd(this.tierMoves.begin(id));
  }

  /**
   * The node to write the content of the file at `entry` by, for who has begun its change: `read`, which was
   * read when `tierMoves.count` was `tierCount`, or the node as it is now when a move of its bytes may have
   * come in between, as what is written on the tier they have left is lost. So is what is written where a
   * move's copy is yet to come, which is waited for.
   */
  private async nodeToWrite(entry: NodeEntry, read: Node, tierCount: number): Promise<Node> {
    if (this.store.pathAddressed) return read;
    await this.tierMoves.over(read.id);
    let node = read;
    if (this.tierMoves.count !== tierCount) {
      node = await this.entryNode(entry);
      if (node.attrs.frozen) throw new NodeFrozenError(node.id);
    }
    if (node.type === NODE_TYPE_FILE) await this.tierMoves.arrived(node.id, tierOf(await this.contentOpts(node)));
    return node;
  }

  /**
   * What follows a node's update: its storage synced once committed, its event and its record, and the
   * comments on one that from now on keeps what is said of it closed to visitors.
   */
  private updated(access: Access, mut: Mutation, entry: NodeEntry, previousNode: Node, node: Node, attrs?: NodeAttrsUpdate): void {
    // A registry's options are the node's attrs and its tier, which only an update of the attrs
    // records: an update that leaves the attrs alone has nothing to sync.
    const reg = attrs ? this.regs[node.type as keyof VfsRegistries] : undefined;
    if (reg) {
      const id = this.store.pathAddressed ? entry.vfsAbsPath : entry.id;
      mut.afterCommit(async () => {
        try {
          await reg.touch(id, this.tierOpts(node) as any);
        } catch (error) {
          if (!(error instanceof NodeNotSupportedError)) {
            logger.error('resource touch failed on update', { error, nodeId: node.id });
          }
        }
      });
    }

    mut.emit('updated', entry.vfsAbsPath, node, previousNode, access.uid);
    mut.audit(access, { op: 'update', node, path: entry.vfsAbsPath, previousNode });
    if (keepsWords(node) && !keepsWords(previousNode)) mut.afterUnlock(() => this.closeComments(access, entry, node));
  }

  /**
   * Close to visitors (`keptAccess`) the comments on `node`, at `entry`, which has just been given the
   * list of the attrs a visitor reads: those none reads on such a node (`isKeptComment`), and
   * what is below them, whoever wrote them. The comments folder of a folder is given the list itself, as
   * one made there now would be, which closes the comments in it. The list is written by then, so what
   * fails here is logged, and left to `comments-repair`.
   */
  private async closeComments(access: Access, entry: NodeEntry, node: Node): Promise<void> {
    const writer: Access = { ...withoutShowAs(access), admin: true, seesHidden: true };
    type Below = { entry: NodeEntry; name: string; node: Node };
    const below = (parent: NodeEntry, name: string, child: Node): Below => ({
      entry: { id: child.id, vfs: this, vfsAbsPath: join(parent.vfsAbsPath, name), absPath: join(parent.absPath || parent.vfsAbsPath, name) },
      name,
      node: child,
    });
    const failed = (path: NodePath, error: unknown) => {
      if (!(error instanceof NodeNotFoundError)) logger.warn('a comment on what keeps its words was not closed to visitors', { path, error });
    };
    /** What is in the nodes at `parents`, in this store alone, but for the softlinks. */
    const inside = async (parents: NodeEntry[]): Promise<Below[]> => {
      if (parents.length === 0) return [];
      const refused = new Map<NodeId, unknown>();
      const listed = await this.childrenOf(parents.map(({ id }) => id), refused);
      return parents.flatMap((parent) => {
        if (refused.has(parent.id)) failed(parent.vfsAbsPath, refused.get(parent.id));
        return (listed.get(parent.id) ?? []).filter((child) => !child.node.props.softlink).map((child) => below(parent, child.name, child.node));
      });
    };

    try {
      const isFolder = node.type === NODE_TYPE_DIRECTORY;
      const on = { ...node, name: basename(entry.vfsAbsPath) };
      const [link] = await this.store.getChildLinks(node.id, { name: COMMENTS_DIR });
      const comments = link && below(entry, COMMENTS_DIR, await this.store.getNode(link.id));

      const found = isFolder && on.name === COMMENTS_DIR ? await inside([entry]) : comments ? [comments] : [];
      const seen = new Set<NodeId>([node.id]);
      let level = found.filter((child) => !child.node.props.softlink && isKeptComment(on, { ...child.node, name: child.name }));
      while (level.length > 0) {
        for (const child of level) seen.add(child.node.id);
        const open = level.flatMap((child) => {
          const props = keptChange(child.node.props);
          return props ? [{ ref: child.entry, props }] : [];
        });
        const settled = await this.updateEach(writer, open);
        for (const [i, outcome] of settled.entries()) {
          if (outcome.status === 'rejected') failed(open[i].ref.vfsAbsPath, outcome.reason);
        }
        level = (await inside(level.map((child) => child.entry))).filter((child) => !seen.has(child.node.id));
      }

      if (isFolder && comments?.node.type === NODE_TYPE_DIRECTORY && !comments.node.props.softlink && !keepsWords(comments.node)) {
        await this.update(writer, comments.entry, { attrs: { [VISITOR_ATTRS_ATTR]: node.attrs[VISITOR_ATTRS_ATTR] } });
      }
    } catch (error) {
      failed(entry.vfsAbsPath, error);
    }
  }

  async rename<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    oldParentRef: NodeReference,
    oldName: string,
    newParentRef: NodeReference,
    newName: string,
    opts?: NodeResolveOptions & { failIfExists?: boolean },
  ): Promise<Node<T>> {
    assertEntryName(newName);

    const oldParentEntry = await this.resolveEntry(access, oldParentRef, { follow: opts?.follow, write: true });
    const newParentEntry = newParentRef === oldParentRef
      ? oldParentEntry
      : sameFolder(oldParentEntry, await this.resolveEntry(access, newParentRef, { follow: opts?.follow, write: true }));

    this.assertMountWritable(oldParentEntry);
    this.assertMountWritable(newParentEntry);

    const settled = async (node: Node<T>): Promise<Node<T>> => {
      const [from, to] = [oldParentEntry, newParentEntry].map((entry) => entry.absPath || entry.vfsAbsPath);
      if (from !== to) await this.settleHidden(access, [{ path: join(to, newName), node }]);
      return node;
    };

    if (oldParentEntry.vfs === this && newParentEntry.vfs === this) {
      if (!this.store.moveChild) {
        throw new NodeInvalidOperationError('rename is not supported on this system backend');
      }

      const moveChild = this.store.moveChild.bind(this.store);

      this.assertNoMountWithin(join(oldParentEntry.vfsAbsPath, oldName), join(oldParentEntry.absPath || oldParentEntry.vfsAbsPath, oldName));

      // First, find the child to get its ID for locking
      const [child] = await this.store.getChildLinks(oldParentEntry.id, { name: oldName });
      if (!child) {
        throw new NodeNotFoundError(`${oldName} in parent`);
      }

      // A folder leaving its folder takes all it holds along, so not what the caller does not see.
      if (oldParentEntry.id !== newParentEntry.id) {
        const hidden = (await this.hiddenIn(access, [child.id])).get(child.id);
        if (hidden) throw new NodeHoldsHiddenError(join(oldParentEntry.absPath || oldParentEntry.vfsAbsPath, oldName), 'move', hidden === 'itself');
      }

      // A node already at the destination name is replaced, so it is locked too
      const [taken] = await this.store.getChildLinks(newParentEntry.id, { name: newName });

      // Lock all affected nodes: old parent, new parent (if different), the node being moved, and
      // the one it replaces
      const nodeIdsToLock = [oldParentEntry.id, child.id];
      if (oldParentEntry.id !== newParentEntry.id) {
        nodeIdsToLock.push(newParentEntry.id);
      }
      if (taken && taken.id !== child.id) {
        nodeIdsToLock.push(taken.id);
      }

      const moved = await this.withTransaction(nodeIdsToLock, async (mut) => {
        // Re-read nodes with locks held
        const oldParent = await this.entryNode(oldParentEntry, mut.tx);
        assertAccess(access, oldParent, 'w');
        assertAccess(access, oldParent, 'x');

        // Re-find the child (state may have changed)
        const [childEntry] = await this.store.getChildLinks(oldParent.id, { name: oldName }, mut.tx);
        if (!childEntry) {
          throw new NodeNotFoundError(`${oldName} in parent`);
        }

        const node = await this.store.getNode<T>(childEntry.id, mut.tx);
        assertAccess(access, node, 'w');
        assertStickyAllows(access, oldParent, node, join(oldParentEntry.absPath || oldParentEntry.vfsAbsPath, oldName));

        const newParent = oldParentEntry.id === newParentEntry.id ? oldParent : await this.entryNode(newParentEntry, mut.tx);
        assertAccess(access, newParent, 'w');
        assertAccess(access, newParent, 'x');

        const [dest] = await this.store.getChildLinks(newParent.id, { name: newName }, mut.tx);
        if (dest) {
          if (opts?.failIfExists) {
            throw new NodeAlreadyExistsError(newParentEntry.id, newName);
          }

          // Both names already lead to the node, its own or a hard link: nothing changes
          if (dest.id === childEntry.id) {
            return node;
          }

          // Replaced since the locks were chosen: the new occupant is not locked
          if (dest.id !== taken?.id) {
            throw new NodeAlreadyExistsError(newParentEntry.id, newName);
          }

          await this.replaceForMove(access, mut, newParentEntry, dest.id, join(newParentEntry.vfsAbsPath, newName));
        }

        // One edge moves; the siblings are not touched
        await moveChild(access.uid, oldParent.id, oldName, newParent.id, newName, mut.tx);

        // A path-addressed store gives the node a new id at its new path
        const movedId = this.store.pathAddressed ? (await this.store.getChildLinks(newParent.id, { name: newName }, mut.tx))[0]?.id ?? childEntry.id : childEntry.id;
        const unmarked = await this.store.getNode<T>(movedId, mut.tx);
        const movedNode = (await this.takeFolders<T>(mut, access.uid, [{ node: unmarked, oldParent, newParent }])).get(movedId) ?? unmarked;

        // Build old and new VFS paths
        const oldPath = join(oldParentEntry.vfsAbsPath, oldName);
        const newPath = join(newParentEntry.vfsAbsPath, newName);
        const newVfsPath = join(newParentEntry.absPath || newParentEntry.vfsAbsPath, newName);

        const newEntry: NodeEntry = {
          id: movedId,
          vfs: this,
          vfsAbsPath: newPath,
          absPath: newVfsPath,
        };

        // Emit child-detached from old parent (pass parent node for type info)
        mut.emit('child-detached', oldParentEntry.vfsAbsPath, oldParent, undefined, access.uid);

        mut.emit('moved', newEntry.vfsAbsPath, movedNode, movedNode, access.uid, oldPath);
        mut.audit(access, { op: 'move', node: movedNode, path: newPath, fromPath: oldPath });
        if (movedNode !== unmarked) this.tookFrom(access, mut, newEntry, unmarked, movedNode);

        // Emit child-attached to new parent (only if different parent)
        if (oldParent.id !== newParent.id) {
          mut.emit('child-attached', newParentEntry.vfsAbsPath, newParent, undefined, access.uid);
        }

        return movedNode;
      });
      return await settled(moved);
    }

    if (oldParentEntry.vfs !== newParentEntry.vfs) {
      return await settled(await this.moveAcross<T>(access, oldParentEntry, oldName, newParentEntry, newName, opts?.failIfExists));
    }

    return await settled(await oldParentEntry.vfs.rename<T>(access, oldParentEntry, oldName, newParentEntry, newName, opts));
  }

  /**
   * Give what a move brings into a folder what is given to what is made there: hidden in a hidden
   * folder, and with the attrs a visitor reads listed in one that lists them. The moved nodes
   * themselves, under the move's locks, whoever owns them. Left as they are: a softlink, which has
   * the access its target calls for, and a node with another hard link, which may be in sight
   * elsewhere. What they hold follows once the move is made (`settleHidden`, `settleBelow`).
   *
   * @returns the nodes that were changed, by id.
   */
  private async takeFolders<T extends NodeAttrs>(
    mut: Mutation,
    uid: UserId,
    moves: { node: Node<T>; oldParent: Node; newParent: Node }[],
  ): Promise<Map<NodeId, Node<T>>> {
    const due = moves.filter(({ node, oldParent, newParent }) => oldParent.id !== newParent.id && !node.props.softlink).map(({ node, newParent }) => {
      const list = node.attrs[VISITOR_ATTRS_ATTR] === undefined ? listFor(newParent, node.type) : undefined;
      return {
        id: node.id,
        ...(isHiddenMode(newParent.props.mode) && !isHiddenMode(node.props.mode) ? { props: { mode: node.props.mode | MODE_HIDDEN } } : {}),
        ...(list !== undefined ? { attrs: { [VISITOR_ATTRS_ATTR]: list } as unknown as NodeAttrsUpdate<T> } : {}),
      };
    }).filter((change) => change.props || change.attrs);
    if (due.length === 0) return new Map();
    const names = await this.linkCountsIn(due.map(({ id }) => id), mut.tx);
    const changes = due.filter(({ id }) => (names.get(id) ?? 1) <= 1);
    return await this.writeEach<T>(mut, uid, changes, (_id, error) => {
      throw error;
    });
  }

  /** What follows the update of a moved node that took something from its new folder (`takeFolders`): as after any, and what it holds. */
  private tookFrom(access: Access, mut: Mutation, entry: NodeEntry, previousNode: Node, node: Node): void {
    this.updated(access, mut, entry, previousNode, node);
    if (node.type === NODE_TYPE_DIRECTORY && keepsWords(node) && !keepsWords(previousNode)) mut.afterUnlock(() => this.settleBelow(access, entry, node));
  }

  /**
   * Give what the moved folder `node`, at `entry`, holds the list of the attrs a visitor reads that it took
   * from its new folder. The move is made by then, so what fails here is logged, and left to `words-repair`.
   */
  private async settleBelow(access: Access, entry: NodeEntry, node: Node): Promise<void> {
    const path = entry.vfsAbsPath;
    try {
      const { failed } = await keepBelow(this, [{ path, list: node.attrs[VISITOR_ATTRS_ATTR] }], {
        writer: withoutShowAs(access),
        countNames: (ids) => this.linkCountsIn(ids),
      });
      for (const { path, error } of failed) logger.warn('what is said of a node in a moved folder is not kept from visitors', { path, error });
    } catch (error) {
      logger.warn('what is said of the nodes in a moved folder is not all kept from visitors', { path, error });
    }
  }

  /**
   * After moves to another folder: what the hidden ones among `moved` hold is hidden like them, and
   * the links to them take their access. The outermost VFS does it, whose paths links name. The moves
   * are made by then, so what fails here is logged: it is hidden where it lies all the same.
   */
  private async settleHidden(access: Access, moved: { path: NodePath; node: Node }[]): Promise<void> {
    const paths = moved.filter(({ node }) => isHiddenMode(node.props.mode) && !node.props.softlink).map(({ path }) => path);
    if (this.mounted || paths.length === 0) return;
    try {
      const { failed } = await markBelow(this, paths, { writer: access });
      for (const { path, error } of failed) logger.warn('what a hidden folder holds was not hidden with it', { path, error });
      await matchLinkAccess(this, paths);
    } catch (error) {
      logger.warn('what was moved into a hidden folder is not all hidden itself', { paths, error });
    }
  }

  /**
   * Refuse to move or remove `vfsPath` while one of this VFS's mounts stands at or under it, as
   * Unix answers `EBUSY`: a mount keeps the path it was mounted at, for `mounts` and for its events.
   * The error names the mount point under `callerPath`, the same node in the caller's paths, which
   * differ when an outer VFS passed the entry down.
   */
  private assertNoMountWithin(vfsPath: NodePath, callerPath: NodePath): void {
    const mounted = this.mountpoints.find((m) => isPathWithin(m.point.vfsAbsPath, vfsPath));
    if (mounted) {
      throw new NodeBusyError(join(callerPath, relative(vfsPath, mounted.point.vfsAbsPath)));
    }
  }

  /**
   * Make room for a move onto a taken name, as Unix `rename` does: the node there goes, unless it
   * has children. A path-addressed store replaces it itself when it moves the edge, and removing it
   * here would also remove the registry content the moved node takes over at that path.
   */
  private async replaceForMove(access: Access, mut: Mutation, parentEntry: NodeEntry, destId: NodeId, destPath: NodePath): Promise<void> {
    if ((await this.store.getChildLinks(destId, undefined, mut.tx)).length > 0) {
      throw new NodeInvalidOperationError(`cannot replace '${destPath}': it has children`);
    }

    const dest = await this.store.getNode(destId, mut.tx);
    assertAccess(access, dest, 'w');
    assertStickyAllows(access, await this.entryNode(parentEntry, mut.tx), dest, destPath);

    if (!this.store.pathAddressed) {
      await this.detachEdge(access, mut, parentEntry, destId, destPath);
    }
  }

  /**
   * Move a node between two VFS backends, where no edge can move: copy its whole tree, have the disk
   * itself take the copy, so that a power cut cannot leave neither, then remove the source. The copy is a
   * new node. A softlink moves as the link itself, never followed. A node already at the destination name is
   * replaced, unless it has children or `failIfExists` is set; it goes before the copy is made, and stays gone
   * when that fails. When the disk does not take the copy, that is removed and the source stays. If removing
   * the source fails part-way, the copy stays and so does what is left of the source.
   * @param onWritten called once the copy is written, when the disk is about to be waited for
   */
  private async moveAcross<T extends NodeAttrs>(
    access: Access,
    oldParentEntry: NodeEntry,
    oldName: string,
    newParentEntry: NodeEntry,
    newName: string,
    failIfExists?: boolean,
    guard?: (node: Node) => void,
    onWritten?: () => void,
  ): Promise<Node<T>> {
    // The source is found by its path, which for any other name leads to another node.
    assertEntryName(oldName, oldParentEntry.absPath || oldParentEntry.vfsAbsPath);

    const oldParent = await oldParentEntry.vfs.get(access, oldParentEntry.vfsAbsPath);
    assertAccess(access, oldParent, 'w');
    assertAccess(access, oldParent, 'x');

    const sourcePath = join(oldParentEntry.vfsAbsPath, oldName);
    const sourceEntry = await oldParentEntry.vfs.resolveEntry(access, sourcePath, { follow: false });
    const source = await oldParentEntry.vfs.get(access, sourceEntry, { follow: false });
    assertAccess(access, source, 'w');
    assertStickyAllows(access, oldParent, source, join(oldParentEntry.absPath || oldParentEntry.vfsAbsPath, oldName));
    guard?.(source);

    // Before the copy: removing the source would refuse only once the copy is made. `mounts` lists
    // the points in the source VFS's own paths, its nested mounts included.
    const mounted = oldParentEntry.vfs.mounts(access).find((m) => isPathWithin(m.point.absPath, sourcePath));
    if (mounted) {
      throw new NodeBusyError(join(oldParentEntry.absPath || oldParentEntry.vfsAbsPath, oldName, relative(sourcePath, mounted.point.absPath)));
    }

    const destPath = join(newParentEntry.vfsAbsPath, newName);
    if (await newParentEntry.vfs.exists(access, destPath, { follow: false })) {
      if (failIfExists) {
        throw new NodeAlreadyExistsError(newParentEntry.id, newName);
      }
      if (await newParentEntry.vfs.childCount(access, destPath, { follow: false, all: true }) > 0) {
        throw new NodeInvalidOperationError(`cannot replace '${destPath}': it has children`);
      }
    }

    const moved = await this.copyTree<T>(access, sourceEntry, newParentEntry, newName, { recursive: true, overwrite: true, follow: false }, onWritten ?? (() => {}));
    await oldParentEntry.vfs.unlink(access, sourcePath, oldParentEntry.vfsAbsPath, { recursive: true, follow: false });

    return moved;
  }

  /** Has the disk itself take what a copy wrote in this VFS. What is stored in the database is there already. */
  private async syncCopied(written: CopyWritten[]): Promise<void> {
    const made = written.map(({ copy, path }) => ({
      id: this.store.pathAddressed ? path : copy.id,
      opts: this.tierOpts(copy),
      isFile: copy.type === NODE_TYPE_FILE && !copy.props.softlink,
    }));
    // Only in a path-addressed store is a folder or a softlink something on the disk
    await this.regs.file?.syncMade?.(this.store.pathAddressed ? made : made.filter(({ isFile }) => isFile));
  }

  async renameMany<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    moves: RenameMove[],
    opts: RenameManyOptions = {},
  ): Promise<PromiseSettledResult<RenamedNode<T>>[]> {
    const results: PromiseSettledResult<RenamedNode<T>>[] = new Array(moves.length);
    const made: PlannedMove[] = [];

    // The links renamed with a move join its chunk, which is that move's alone.
    const batch = opts.renameLinks ? 1 : WRITE_BATCH;
    for (let start = 0; start < moves.length; start += batch) {
      if (opts.signal?.aborted) {
        results.fill({ status: 'rejected', reason: opts.signal.reason }, start);
        break;
      }

      const planned = await this.planMoves(access, moves.slice(start, start + batch), start, results);

      const own: PlannedMove[] = [];
      const mounted = new Map<NodeVFS, PlannedMove[]>();
      for (const move of planned) {
        const vfs = move.fromParent.vfs;
        if (vfs !== move.toParent.vfs) continue;
        if (vfs === this) own.push(move);
        else mounted.set(vfs, [...mounted.get(vfs) ?? [], move]);
      }

      if (own.length > 0) await this.renameChunk<T>(access, own, opts, results);

      for (const [vfs, group] of mounted) {
        const settled = await vfs.renameMany<T>(
          access,
          group.map(({ fromParent, fromName, toParent, toName, guard }) => ({ fromParent, fromName, toParent, toName, guard })),
          opts,
        );
        group.forEach((move, i) => {
          results[move.index] = settled[i];
        });
      }

      // Between two stores no edge can move: the tree is copied and the source removed, and the
      // links follow below. The copies are written one after another and waited for together, since a disk
      // takes many files at once in little more time than one.
      const underWay = new Map<PlannedMove, Promise<void>>();
      for (const move of planned) {
        if (move.fromParent.vfs === move.toParent.vfs) continue;
        if (underWay.size >= MOVES_AT_ONCE) await Promise.race(underWay.values());
        if ([...underWay.keys()].some((other) => !isApart(move, other))) await Promise.all(underWay.values());
        const isWritten = Promise.withResolvers<void>();
        const moved = this.moveAcross<T>(access, move.fromParent, move.fromName, move.toParent, move.toName, opts.failIfExists, move.guard, isWritten.resolve)
          .then((node) => {
            results[move.index] = { status: 'fulfilled', value: { node, relinked: 0 } };
          }, (reason) => {
            results[move.index] = { status: 'rejected', reason };
          }).finally(() => underWay.delete(move));
        underWay.set(move, moved);
        await Promise.race([isWritten.promise, moved]);
      }
      await Promise.all(underWay.values());

      for (const move of planned) {
        const result = results[move.index];
        if (result?.status === 'fulfilled' && !result.value.already) made.push(move);
      }
    }

    // The outermost VFS reaches every store, so it is the one that re-points what no chunk could.
    if (opts.relink !== false && !this.mounted && made.length > 0) {
      await this.relinkElsewhere(access, made, results);
    }
    await this.settleHidden(
      access,
      made.flatMap((move) => {
        const result = results[move.index];
        return result.status === 'fulfilled' && dirname(move.from) !== dirname(move.to) ? [{ path: move.to, node: result.value.node }] : [];
      }),
    );

    return results;
  }

  /**
   * A chunk's moves with both parents resolved, each parent once. A move that cannot be made at
   * all — a parent that does not resolve or is on a read-only mount, the root itself — gets its
   * result here and is left out.
   */
  private async planMoves<T extends NodeAttrs>(
    access: Access,
    chunk: RenameMove[],
    start: number,
    results: PromiseSettledResult<RenamedNode<T>>[],
  ): Promise<PlannedMove[]> {
    const parents = new Map<NodePath, Promise<NodeEntry>>();
    const parent = (path: NodePath): Promise<NodeEntry> => {
      let entry = parents.get(path);
      if (!entry) {
        entry = this.resolveEntry(access, path, { write: true });
        parents.set(path, entry);
      }
      return entry;
    };

    const planned: PlannedMove[] = [];
    for (const [i, move] of chunk.entries()) {
      const index = start + i;
      try {
        let ends: Pick<PlannedMove, 'fromParent' | 'fromName' | 'toParent' | 'toName'>;
        if ('from' in move) {
          const from = this.normalizePath(move.from);
          const to = this.normalizePath(move.to);
          if (from === '/' || to === '/') throw new NodeInvalidOperationError('cannot move the root');
          const [fromParent, toParent] = await Promise.all([parent(dirname(from)), parent(dirname(to))]);
          ends = { fromParent, fromName: basename(from), toParent: sameFolder(fromParent, toParent), toName: basename(to) };
        } else {
          ends = move;
        }
        assertEntryName(ends.toName);

        this.assertMountWritable(ends.fromParent);
        this.assertMountWritable(ends.toParent);

        planned.push({
          index,
          ...ends,
          from: join(ends.fromParent.absPath || ends.fromParent.vfsAbsPath, ends.fromName),
          to: join(ends.toParent.absPath || ends.toParent.vfsAbsPath, ends.toName),
          guard: move.guard,
        });
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }

    return planned;
  }

  /**
   * One chunk of `renameMany` within this VFS's own store. Its moves are screened against each
   * other, their edges and the links to re-point are read, and they are made in one transaction
   * under the whole lock set. A link that appeared between the read and the locks means the lock
   * set was short of it, so the chunk is read and tried once more.
   */
  private async renameChunk<T extends NodeAttrs>(
    access: Access,
    moves: PlannedMove[],
    opts: RenameManyOptions,
    results: PromiseSettledResult<RenamedNode<T>>[],
  ): Promise<void> {
    const reject = (move: PlannedMove, reason: unknown) => {
      if (!move.ofLink) results[move.index] = { status: 'rejected', reason };
    };

    if (!this.store.moveChild && !this.store.moveChildren) {
      const reason = new NodeInvalidOperationError('rename is not supported on this system backend');
      for (const move of moves) reject(move, reason);
      return;
    }

    const screened = this.screenMoves(moves, reject);

    for (let attempt = 0;; attempt++) {
      const links = opts.renameLinks && opts.relink !== false ? await this.linksToRename(access, screened) : [];
      const plan = await this.readMoves<T>([...screened, ...links], opts, results);
      // A folder leaving its folder takes all it holds along, so not what the caller does not see.
      const leaving = plan.moves.filter((move) => move.fromParent.id !== move.toParent.id);
      const hidden = await this.hiddenIn(access, leaving.map((move) => move.childId));
      for (const move of leaving) {
        const found = hidden.get(move.childId);
        if (found) reject(move, new NodeHoldsHiddenError(move.from, 'move', found === 'itself'));
      }
      if (hidden.size > 0) plan.moves = plan.moves.filter((move) => move.fromParent.id === move.toParent.id || !hidden.has(move.childId));
      if (plan.moves.length === 0) return;

      // Refusals are known before anything is written, so they stand whatever becomes of the rest.
      const refused = new Map<number, unknown>();
      try {
        const done = await this.withTransaction([...plan.nodeIds, ...plan.linkIds], (mut) => this.moveBatch<T>(access, mut, plan, opts, refused));
        for (const move of plan.moves) {
          if (move.ofLink) continue;
          const value = done.get(move.index);
          results[move.index] = value ? { status: 'fulfilled', value } : { status: 'rejected', reason: refused.get(move.index) };
          if (value && opts.renameLinks) value.linksRenamed = plan.moves.filter((other) => other.ofLink && done.has(other.index)).length;
        }
        return;
      } catch (error) {
        if (error instanceof LinksChangedError && attempt === 0) continue;
        // Rolled back: nothing in the chunk was written.
        for (const move of plan.moves) reject(move, refused.get(move.index) ?? error);
        return;
      }
    }
  }

  /**
   * The moves of a chunk that can be made together, as the paths say before anything is read:
   * none into its own subtree, from under a mount point, onto a name another move takes or leaves,
   * or into a tree another move takes away. Each source once.
   */
  private screenMoves(moves: PlannedMove[], reject: (move: PlannedMove, reason: unknown) => void): PlannedMove[] {
    const sources = new Map<string, PlannedMove>();
    for (const move of moves) {
      const key = edgeKey(move.fromParent.id, move.fromName);
      if (!sources.has(key)) sources.set(key, move);
    }
    const sourcePaths = new Map(moves.map((move) => [move.from, move]));

    const claimed = new Set<string>();
    const kept: PlannedMove[] = [];
    for (const move of moves) {
      try {
        this.assertNoMountWithin(join(move.fromParent.vfsAbsPath, move.fromName), move.from);
        if (sources.get(edgeKey(move.fromParent.id, move.fromName)) !== move) {
          throw new NodeInvalidOperationError(`'${move.from}' is moved twice in one call`);
        }
        if (move.to !== move.from && isPathWithin(move.to, move.from)) {
          throw new NodeInvalidOperationError(`cannot move '${move.from}' into itself`);
        }

        const dest = edgeKey(move.toParent.id, move.toName);
        const vacated = sources.get(dest);
        if (vacated && vacated !== move) {
          throw new NodeInvalidOperationError(`cannot move '${move.from}' to '${move.to}', which is moved in the same call`);
        }
        if (claimed.has(dest)) {
          throw new NodeAlreadyExistsError(move.toParent.id, move.toName);
        }
        for (let at = dirname(move.to); at.length > 1; at = dirname(at)) {
          const other = sourcePaths.get(at);
          if (other && other !== move) {
            throw new NodeInvalidOperationError(`cannot move '${move.from}' into '${at}', which is moved in the same call`);
          }
        }

        claimed.add(dest);
        kept.push(move);
      } catch (reason) {
        reject(move, reason);
      }
    }

    return kept;
  }

  /**
   * `renameLinks`: a move for each link to a moved node that bears its old name, to the new one in
   * the same folder. Left out are links in a folder the caller may not write, and those inside the
   * moved tree, whose own path changes with it.
   */
  private async linksToRename(access: Access, moves: PlannedMove[]): Promise<PlannedMove[]> {
    const renamed = moves.filter((move) => move.fromName !== move.toName);
    if (renamed.length === 0 || !this.store.findSoftlinksUnder) return [];

    const links = await this.store.findSoftlinksUnder(renamed.map((move) => move.from), RELINK_LIMIT + 1);
    const entries = await this.resolveIdEntries(access, links.map((link) => link.id));
    const folders = await this.readNodes([...new Set([...entries.values()].flat().map((entry) => entry.parentId))]);
    const named: PlannedMove[] = [];
    for (const link of links) {
      const move = renamed.find((move) => move.from === link.props.softlink);
      if (!move) continue;
      const above = rootOf(move);
      for (const { path, parentId } of entries.get(link.id) ?? []) {
        const folder = folders.get(parentId);
        const at = above + path;
        if (basename(path) !== move.fromName || isPathWithin(at, move.from)) continue;
        if (!folder || !verifyAccess(access, folder.props, 'w') || !verifyAccess(access, folder.props, 'x')) continue;
        const parent: NodeEntry = { id: parentId, vfs: this, vfsAbsPath: dirname(path), absPath: dirname(at) };
        named.push({
          // Past every index of the call, whose results are the caller's.
          index: Number.MAX_SAFE_INTEGER - named.length,
          fromParent: parent,
          fromName: move.fromName,
          toParent: parent,
          toName: move.toName,
          from: at,
          to: join(dirname(at), move.toName),
          ofLink: true,
        });
      }
    }
    return named;
  }

  /**
   * What a chunk's transaction needs to know before it begins: the node at each source and the
   * one each destination name holds, and the links to re-point, which with the parents make the
   * lock set. A source that is gone while its destination is there was moved by an earlier call
   * (`already`); one gone otherwise is refused.
   */
  private async readMoves<T extends NodeAttrs>(
    moves: PlannedMove[],
    opts: RenameManyOptions,
    results: PromiseSettledResult<RenamedNode<T>>[],
  ): Promise<MovePlan> {
    const edges = await this.namedEdges(moves.flatMap((move) => [
      { parentId: move.fromParent.id, name: move.fromName },
      { parentId: move.toParent.id, name: move.toName },
    ]));

    const read: ReadMove[] = [];
    const already: { move: PlannedMove; id: NodeId }[] = [];
    for (const move of moves) {
      const childId = edges.get(edgeKey(move.fromParent.id, move.fromName));
      const takenId = edges.get(edgeKey(move.toParent.id, move.toName));
      if (childId !== undefined) read.push({ ...move, childId, takenId });
      else if (takenId !== undefined) already.push({ move, id: takenId });
      else results[move.index] = { status: 'rejected', reason: new NodeNotFoundError(move.from) };
    }

    if (already.length > 0) {
      const nodes = await this.readNodes<T>(already.map((entry) => entry.id));
      for (const { move, id } of already) {
        try {
          const node = nodes.get(id);
          if (!node) throw new NodeNotFoundError(move.from);
          move.guard?.(node);
          results[move.index] = { status: 'fulfilled', value: { node, relinked: 0, already: true } };
        } catch (reason) {
          results[move.index] = { status: 'rejected', reason };
        }
      }
    }

    const links = opts.relink !== false && read.length > 0 && this.store.findSoftlinksUnder
      ? await this.store.findSoftlinksUnder(read.map((move) => move.from), RELINK_LIMIT + 1)
      : [];
    if (links.length > RELINK_LIMIT) {
      const reason = new NodeInvalidOperationError(`more than ${RELINK_LIMIT} links point into the moved paths; move fewer at a time`);
      for (const move of read) results[move.index] = { status: 'rejected', reason };
      return { moves: [], nodeIds: [], linkIds: new Set(), peerIds: [] };
    }
    const peerIds = opts.relink !== false ? await this.relationPeers(read) : [];

    const nodeIds = new Set<NodeId>();
    for (const move of read) {
      nodeIds.add(move.fromParent.id).add(move.toParent.id).add(move.childId);
      if (move.takenId !== undefined) nodeIds.add(move.takenId);
    }

    return { moves: read, nodeIds: [...nodeIds], linkIds: new Set([...links.map((link) => link.id), ...peerIds]), peerIds };
  }

  /** The other halves, in this store, of the relation links among `moves`: their `peerLink` names a path that moves. */
  private async relationPeers(moves: ReadMove[]): Promise<NodeId[]> {
    const nodes = await this.readNodes<RelationAttrs>(moves.map((move) => move.childId));
    const peers = new Set<NodeId>();
    for (const move of moves) {
      const node = nodes.get(move.childId);
      const peerLink = node?.props.softlink ? node.attrs.relation?.peerLink : undefined;
      const above = rootOf(move);
      if (!peerLink?.startsWith(`${above}/`)) continue;
      const peer = await this.resolveEntry(ADMIN_ACCESS, peerLink.slice(above.length), { follow: false, readlink: true }).catch(() => undefined);
      if (peer?.vfs === this) peers.add(peer.id);
    }
    return [...peers];
  }

  /** The child id of each `(parent, name)` edge there is, keyed by `edgeKey`; in one read where the store can. */
  private async namedEdges(edges: ParentLink[], tx?: Transaction): Promise<Map<string, NodeId>> {
    const found = new Map<string, NodeId>();
    if (this.store.findChildLinks) {
      for (const edge of await this.store.findChildLinks(edges, tx)) found.set(edgeKey(edge.parentId, edge.name), edge.id);
      return found;
    }
    for (const { parentId, name } of edges) {
      const [link] = await this.store.getChildLinks(parentId, { name }, tx);
      if (link) found.set(edgeKey(parentId, name), link.id);
    }
    return found;
  }

  /**
   * A chunk's moves, under its locks and in its transaction. Every check comes before the first
   * write — `rename`'s on each move, then the names to be replaced, then that the lock set holds the
   * links to re-point — so a refusal leaves nothing half done even in a store without transactions.
   * A move that fails a check is put in `refused` and left out; a stale lock set throws, failing the chunk.
   *
   * @returns the moves made, by index.
   */
  private async moveBatch<T extends NodeAttrs>(
    access: Access,
    mut: Mutation,
    plan: MovePlan,
    opts: RenameManyOptions,
    refused: Map<number, unknown>,
  ): Promise<Map<number, RenamedNode<T>>> {
    const done = new Map<number, RenamedNode<T>>();
    const nodes = await this.readNodes<T>(plan.nodeIds, mut.tx);
    const edges = await this.namedEdges(
      plan.moves.flatMap((move) => [
        { parentId: move.fromParent.id, name: move.fromName },
        { parentId: move.toParent.id, name: move.toName },
      ]),
      mut.tx,
    );

    let accepted: AcceptedMove<T>[] = [];
    for (const move of plan.moves) {
      try {
        const oldParent = nodes.get(move.fromParent.id);
        if (!oldParent) throw new NodeNotFoundError(dirname(move.from));
        assertAccess(access, oldParent, 'w');
        assertAccess(access, oldParent, 'x');

        // Another node there now is one the locks do not cover.
        const childId = edges.get(edgeKey(move.fromParent.id, move.fromName));
        const node = childId === move.childId ? nodes.get(childId) : undefined;
        if (!node) throw new NodeNotFoundError(move.from);
        assertAccess(access, node, 'w');
        assertStickyAllows(access, oldParent, node, move.from);
        move.guard?.(node);

        const newParent = nodes.get(move.toParent.id);
        if (!newParent) throw new NodeNotFoundError(dirname(move.to));
        assertAccess(access, newParent, 'w');
        assertAccess(access, newParent, 'x');

        const destId = edges.get(edgeKey(move.toParent.id, move.toName));
        if (destId !== undefined) {
          if (opts.failIfExists || move.ofLink) throw new NodeAlreadyExistsError(move.toParent.id, move.toName);
          // Both names already lead to the node, its own or a hard link: nothing changes.
          if (destId === move.childId) {
            done.set(move.index, { node, relinked: 0 });
            continue;
          }
          if (destId !== move.takenId) throw new NodeAlreadyExistsError(move.toParent.id, move.toName);
        }

        accepted.push({ ...move, node, oldParent, newParent, replaces: destId });
      } catch (reason) {
        refused.set(move.index, reason);
      }
    }

    // A taken name is given up by a node without children that the caller may write and no mount
    // stands on, as `rename` replaces one.
    const replacing = accepted.filter((move) => move.replaces !== undefined);
    if (replacing.length > 0) {
      const children = await this.childLinksIn(replacing.map((move) => move.replaces!), mut.tx);
      for (const move of replacing) {
        try {
          if ((children.get(move.replaces!)?.length ?? 0) > 0) throw new NodeInvalidOperationError(`cannot replace '${move.to}': it has children`);
          const dest = nodes.get(move.replaces!);
          if (!dest) throw new NodeAlreadyExistsError(move.toParent.id, move.toName);
          assertAccess(access, dest, 'w');
          assertStickyAllows(access, move.newParent, dest, move.to);
          if (this.mountpoints.some((mount) => mount.point.id === move.replaces)) throw new NodeBusyError(move.to);
        } catch (reason) {
          refused.set(move.index, reason);
        }
      }
      accepted = accepted.filter((move) => !refused.has(move.index));
    }
    // A link is renamed with the node it leads to, or not at all.
    if (accepted.every((move) => move.ofLink)) accepted = [];

    const relinks = opts.relink !== false && accepted.length > 0 ? await this.relinksFor(access, mut, accepted, plan) : [];

    for (const move of accepted) {
      this.declareWrite(mut, move.node.type);
      // A path-addressed store replaces the node there itself when it moves the edge.
      if (move.replaces !== undefined && !this.store.pathAddressed) {
        await this.detachEdge(access, mut, move.toParent, move.replaces, join(move.toParent.vfsAbsPath, move.toName));
      }
    }

    await this.moveEdges(
      access.uid,
      accepted.map((move) => ({
        from: { parentId: move.fromParent.id, name: move.fromName },
        to: { parentId: move.toParent.id, name: move.toName },
      })),
      mut.tx,
    );

    // A path-addressed store gives a node a new id at its new path.
    let moved = new Map(accepted.map((move) => [move.index, move.node]));
    if (this.store.pathAddressed && accepted.length > 0) {
      const after = await this.namedEdges(accepted.map((move) => ({ parentId: move.toParent.id, name: move.toName })), mut.tx);
      const ids = new Map(accepted.map((move) => [move.index, after.get(edgeKey(move.toParent.id, move.toName)) ?? move.childId]));
      const read = await this.readNodes<T>([...ids.values()], mut.tx);
      moved = new Map(accepted.map((move) => [move.index, read.get(ids.get(move.index)!) ?? move.node]));
    }

    const hidden = await this.takeFolders<T>(mut, access.uid, accepted.map((move) => ({ ...move, node: moved.get(move.index)! })));

    const relinked = new Map<number, number>();
    if (relinks.length > 0) {
      const written = await this.writeEach(mut, access.uid, relinks.map((relink) => relink.change), (_id, error) => {
        throw error;
      });
      const paths = await this.store.resolvePaths?.(relinks.map((relink) => relink.link.id), mut.tx) ?? new Map<NodeId, StoredPath[]>();
      for (const { link, move, change } of relinks) {
        const node = written.get(link.id);
        // A link that was itself the node a move replaced is gone.
        if (!node) continue;
        if (move) relinked.set(move.index, (relinked.get(move.index) ?? 0) + 1);
        const path = paths.get(link.id)?.[0]?.path;
        if (path === undefined) continue;
        const entry: NodeEntry = { id: link.id, vfs: this, vfsAbsPath: path, absPath: path };
        this.updated(access, mut, entry, { ...link, props: { ...link.props, count: node.props.count } }, node, change.attrs);
      }
    }

    for (const move of accepted) {
      const unmarked = moved.get(move.index)!;
      const node = hidden.get(unmarked.id) ?? unmarked;
      const oldPath = join(move.fromParent.vfsAbsPath, move.fromName);
      const newPath = join(move.toParent.vfsAbsPath, move.toName);

      mut.emit('child-detached', move.fromParent.vfsAbsPath, move.oldParent, undefined, access.uid);
      mut.emit('moved', newPath, node, node, access.uid, oldPath);
      mut.audit(access, { op: 'move', node, path: newPath, fromPath: oldPath });
      if (node !== unmarked) this.tookFrom(access, mut, { id: node.id, vfs: this, vfsAbsPath: newPath, absPath: move.to }, unmarked, node);
      if (move.oldParent.id !== move.newParent.id) {
        mut.emit('child-attached', move.toParent.vfsAbsPath, move.newParent, undefined, access.uid);
      }

      done.set(move.index, { node, relinked: relinked.get(move.index) ?? 0 });
    }

    return done;
  }

  /**
   * The links a chunk's moves re-point, read again under its transaction: each must be one the
   * lock set holds, or the set is stale. A link follows whoever owns it: it still leads to the
   * same node, so nobody gains or loses anything by it, and the right to make the move is all that
   * is asked (EIN-2476). The softlink takes the longest moved source it starts with; a relation
   * link's `peerLink` follows the same moves, also where the other half it names is what moved.
   */
  private async relinksFor<T extends NodeAttrs>(access: Access, mut: Mutation, moves: AcceptedMove<T>[], { linkIds, peerIds }: MovePlan): Promise<Relink[]> {
    if (!this.store.findSoftlinksUnder) return [];

    const where = movedPath(moves);
    const links = new Map((await this.store.findSoftlinksUnder(moves.map((move) => move.from), RELINK_LIMIT + 1, mut.tx)).map((link) => [link.id, link]));
    for (const [id, peer] of await this.readNodes(peerIds.filter((id) => !links.has(id)), mut.tx)) links.set(id, peer);

    const relinks: Relink[] = [];
    for (const link of links.values()) {
      if (!linkIds.has(link.id)) throw new LinksChangedError();
      const target = where(link.props.softlink ?? '');
      const relation = (link.attrs as RelationAttrs).relation;
      const peer = relation?.peerLink ? where(relation.peerLink) : undefined;
      if (!target && !peer) continue;

      relinks.push({
        link,
        // A link the caller may not read follows without being counted, which would tell of it.
        move: verifyAccess(access, link.props, 'r') ? target?.move : undefined,
        change: {
          id: link.id,
          ...(target ? { props: { softlink: target.path } } : {}),
          ...(relation && peer ? { attrs: { relation: { ...relation, peerLink: peer.path } } } : {}),
        },
      });
    }
    return relinks;
  }

  /**
   * After every chunk, the links still at a path a move left: those another store holds, which no
   * chunk's transaction reaches, and those to a node moved between stores. Found as the caller
   * sees them and re-pointed with `updateEach`, each counted to its move. A move whose source a
   * later move filled again, or whose tree one filled, is left out: a link there now means the
   * newcomer.
   */
  private async relinkElsewhere<T extends NodeAttrs>(access: Access, made: PlannedMove[], results: PromiseSettledResult<RenamedNode<T>>[]): Promise<void> {
    const destinations = new Set<NodePath>();
    const aboveDestinations = new Set<NodePath>();
    for (const move of made) {
      destinations.add(move.to);
      for (let at = dirname(move.to); at.length > 1; at = dirname(at)) aboveDestinations.add(at);
    }
    const refilled = (path: NodePath): boolean => {
      if (aboveDestinations.has(path)) return true;
      for (let at = path; at.length > 1; at = dirname(at)) {
        if (destinations.has(at)) return true;
      }
      return false;
    };
    const left = made.filter((move) => !refilled(move.from));
    if (left.length === 0) return;

    const where = movedPath(left);
    const changes: NodeChange[] = [];
    const follows: PlannedMove[] = [];
    for (const link of await this.findLinksUnder(access, left.map((move) => move.from), RELINK_LIMIT)) {
      const target = where(link.target);
      if (!target) continue;
      const relation = (link.node.attrs as RelationAttrs).relation;
      const peer = relation?.peerLink ? where(relation.peerLink) : undefined;
      changes.push({
        ref: link.absPath,
        readlink: true,
        props: { softlink: target.path },
        ...(relation && peer ? { attrs: { relation: { ...relation, peerLink: peer.path } } } : {}),
      });
      follows.push(target.move);
    }
    if (changes.length === 0) return;

    const settled = await this.updateEach(access, changes);
    settled.forEach((outcome, i) => {
      const result = results[follows[i].index];
      if (outcome.status === 'fulfilled' && result?.status === 'fulfilled') result.value.relinked++;
      else if (outcome.status === 'rejected') logger.warn('a link to a moved path was not re-pointed', { path: changes[i].ref, error: outcome.reason });
    });
  }

  /** Move many edges in one statement where the store can, otherwise one at a time in the same transaction. */
  private async moveEdges(uid: UserId, moves: EdgeMove[], tx: Transaction): Promise<void> {
    if (moves.length === 0) return;
    if (this.store.moveChildren) {
      await this.store.moveChildren(uid, moves, tx);
      return;
    }
    for (const { from, to } of moves) await this.store.moveChild!(uid, from.parentId, from.name, to.parentId, to.name, tx);
  }

  /** Child edges for many nodes inside a transaction, batched when the store can do it. */
  private async childLinksIn(ids: NodeId[], tx: Transaction): Promise<Map<NodeId, NodeChild[]>> {
    if (this.store.getChildLinksMany) return await this.store.getChildLinksMany(ids, tx);
    const links = new Map<NodeId, NodeChild[]>();
    for (const id of ids) links.set(id, await this.store.getChildLinks(id, undefined, tx));
    return links;
  }

  async link<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    ref: NodeReference,
    parentRef: NodeReference,
    name: string,
    opts?: NodeResolveOptions,
  ): Promise<Node<T>> {
    assertEntryName(name);

    const entry = await this.resolveEntry(access, ref, opts);
    const parentEntry = await this.resolveEntry(access, parentRef, { follow: opts?.follow, write: true });

    this.assertMountWritable(parentEntry);

    if (entry.vfs === this && parentEntry.vfs === this) {
      if (!this.store.linkChild) {
        throw new NodeInvalidOperationError('link is not supported on this system backend');
      }

      // Lock both the parent and the node being linked
      return this.withTransaction([parentEntry.id, entry.id], async (mut) => {
        return this.doLinkInternal<T>(access, mut, entry, parentEntry, name);
      });
    }

    if (entry.vfs !== parentEntry.vfs) {
      throw new NodeInvalidOperationError('cannot link across different VFS backends');
    }

    return await entry.vfs.link<T>(access, entry, parentEntry, name, opts);
  }

  /** Internal link implementation - assumes locks are already held. */
  private async doLinkInternal<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    mut: Mutation,
    entry: NodeEntry,
    parentEntry: NodeEntry,
    name: string,
  ): Promise<Node<T>> {
    if (!this.store.linkChild) {
      throw new NodeInvalidOperationError('link is not supported on this system backend');
    }

    const parent = await this.entryNode(parentEntry, mut.tx);
    assertAccess(access, parent, 'w');
    assertAccess(access, parent, 'x');

    // Reject duplicate names — except when a dynamic store (filesystem)
    // already reflects the node itself under this name, which is the one case
    // `linkChild` is allowed to treat as a no-op.
    const [existing] = await this.store.getChildLinks(parent.id, { name }, mut.tx);
    if (existing && existing.id !== entry.id) {
      throw new NodeAlreadyExistsError(parent.id, name);
    }

    const node = await this.entryNode<T>(entry, mut.tx);
    assertIdentityCreatable(access, join(parentEntry.vfsAbsPath, name), node.type, 'link');
    assertHardLinkable(access, node, join(parentEntry.vfsAbsPath, name));

    // One new edge, whatever the directory's size
    await this.store.linkChild(access.uid, parent.id, entry.id, name, mut.tx);

    // The store raised the link count as part of that edge, so the node we
    // already hold plus one is what a re-read would have said.
    const linkedNode: Node<T> = { ...node, props: { ...node.props, count: node.props.count + 1 } };

    // The parent, as on `create` and `mv`: a hard link is the one attachment with
    // no `created` event, so a consumer bound to the container's type is the only
    // one that can see it — which is what makes carrying the parent the useful half.
    mut.emit('child-attached', parentEntry.vfsAbsPath, parent, undefined, access.uid);
    mut.linkChanged(join(parentEntry.vfsAbsPath, name), entry.id);
    mut.audit(access, { op: 'link', node: linkedNode, path: join(parentEntry.vfsAbsPath, name) });

    return linkedNode;
  }

  async unlink(
    access: Access,
    ref: NodeReference,
    parentRef: NodeReference,
    opts?: NodeResolveOptions & {
      recursive?: boolean;
    },
  ): Promise<boolean> {
    const entry = await this.resolveEntry(access, ref, { ...opts, write: true });
    const parentEntry = await this.resolveEntry(access, parentRef, { follow: opts?.follow, write: true });

    this.assertMountWritable(parentEntry);

    if (entry.vfs === this && parentEntry.vfs === this) {
      if (!this.store.unlinkChild) {
        throw new NodeInvalidOperationError('unlink is not supported on this system backend');
      }

      // Before anything goes: a recursive unlink would otherwise empty the rest of the tree first.
      // The walk below still refuses a mount point it meets by id.
      this.assertNoMountWithin(entry.vfsAbsPath, entry.absPath || entry.vfsAbsPath);

      // Empty the subtree before touching the edge that holds it, so the tree
      // stays reachable while it drains: an abort part-way leaves a smaller but
      // consistent tree that re-running the same unlink finishes. Only when
      // this is the node's last link — a node still linked elsewhere keeps its
      // children, we are just dropping one edge.
      //
      // Children can arrive between the subtree emptying and the edge going — a pipeline reacting
      // to the members just removed — so it is emptied again, a few times before giving up. A
      // store that can remove a whole directory at once does, for an access no check refuses.
      const detach = () =>
        this.withTransaction(
          [parentEntry.id, entry.id],
          (mut) => this.detachEdge(access, mut, parentEntry, entry.id, entry.vfsAbsPath),
        );
      if (!opts?.recursive) return await detach();
      const node = await this.entryNode(entry);
      if (node.props.count > 1) return await detach();
      assertStickyAllows(access, await this.entryNode(parentEntry), node, entry.absPath || entry.vfsAbsPath);
      if (this.store.deleteTree && node.type === NODE_TYPE_DIRECTORY && bypassesAccess(access)) {
        return await this.withTransaction([parentEntry.id, entry.id], (mut) => this.deleteTree(access, mut, parentEntry, entry));
      }
      for (let pass = 1;; pass++) {
        await this.reapSubtrees(access, [entry]);
        try {
          return await detach();
        } catch (error) {
          if (!(error instanceof NodeNotEmptyError) || pass >= REFILLED_PASSES) throw error;
        }
      }
    }

    if (entry.vfs !== parentEntry.vfs) {
      throw new NodeInvalidOperationError('cannot unlink across different VFS backends');
    }

    return await entry.vfs.unlink(access, entry, parentEntry, opts);
  }

  async unlinkMany(access: Access, targets: UnlinkTarget[], opts: { signal?: AbortSignal; recursive?: boolean } = {}): Promise<PromiseSettledResult<boolean>[]> {
    const results: PromiseSettledResult<boolean>[] = new Array(targets.length);

    for (let start = 0; start < targets.length; start += WRITE_BATCH) {
      if (opts.signal?.aborted) {
        results.fill({ status: 'rejected', reason: opts.signal.reason }, start);
        break;
      }

      // Each parent once a chunk.
      const parents = new Map<NodePath, Promise<NodeEntry>>();
      const planned = new Map<NodeVFS, PlannedUnlink[]>();
      for (const [i, target] of targets.slice(start, start + WRITE_BATCH).entries()) {
        const index = start + i;
        try {
          let parent: NodeEntry;
          let name: string;
          if (typeof target === 'string') {
            const path = this.normalizePath(target);
            if (path === '/') throw new NodeInvalidOperationError('cannot unlink the root');
            let entry = parents.get(dirname(path));
            if (!entry) {
              entry = this.resolveEntry(access, dirname(path), { write: true });
              parents.set(dirname(path), entry);
            }
            parent = await entry;
            name = basename(path);
          } else {
            ({ parent, name } = target);
          }
          this.assertMountWritable(parent);
          planned.set(parent.vfs, [...planned.get(parent.vfs) ?? [], { index, parent, name, path: join(parent.absPath || parent.vfsAbsPath, name) }]);
        } catch (reason) {
          results[index] = { status: 'rejected', reason };
        }
      }

      for (const [vfs, group] of planned) {
        if (vfs === this) {
          await this.unlinkChunk(access, group, results, opts.recursive);
          continue;
        }
        const settled = await vfs.unlinkMany(access, group.map(({ parent, name }) => ({ parent, name })), { recursive: opts.recursive });
        group.forEach((item, i) => {
          results[item.index] = settled[i];
        });
      }
    }

    return results;
  }

  /**
   * One chunk of `unlinkMany` within this VFS's own store: the edges read, then removed in one
   * transaction under the lock set of their parents and children. With `recursive`, the subtrees of
   * the nodes losing their last link are emptied first, together.
   */
  private async unlinkChunk(access: Access, items: PlannedUnlink[], results: PromiseSettledResult<boolean>[], recursive = false): Promise<void> {
    if (!this.store.unlinkChild && !this.store.unlinkChildren) {
      const reason = new NodeInvalidOperationError('unlink is not supported on this system backend');
      for (const item of items) results[item.index] = { status: 'rejected', reason };
      return;
    }

    const edges = await this.namedEdges(items.map((item) => ({ parentId: item.parent.id, name: item.name })));
    const named = new Set<string>();
    let live: (PlannedUnlink & { childId: NodeId })[] = [];
    for (const item of items) {
      const key = edgeKey(item.parent.id, item.name);
      const childId = edges.get(key);
      try {
        this.assertNoMountWithin(join(item.parent.vfsAbsPath, item.name), item.path);
        if (childId === undefined || named.has(key)) throw new NodeNotFoundError(item.path);
        named.add(key);
        live.push({ ...item, childId });
      } catch (reason) {
        results[item.index] = { status: 'rejected', reason };
      }
    }
    // A node that gained children after its subtree was emptied is emptied again, as `unlink` does.
    for (let pass = 1;; pass++) {
      if (recursive) live = await this.reapChunk(access, live, results);
      if (live.length === 0) return;

      // Refusals are known before anything is written, so they stand whatever becomes of the rest.
      const refused = new Map<number, unknown>();
      try {
        const lockIds = live.flatMap((item) => [item.parent.id, item.childId]);
        const deleted = await this.withTransaction(lockIds, (mut) => this.unlinkBatch(access, mut, live, refused));
        for (const item of live) {
          results[item.index] = refused.has(item.index) ? { status: 'rejected', reason: refused.get(item.index) } : { status: 'fulfilled', value: deleted.has(item.index) };
        }
      } catch (error) {
        // Rolled back: nothing in the chunk was written.
        for (const item of live) results[item.index] = { status: 'rejected', reason: refused.get(item.index) ?? error };
        return;
      }
      if (!recursive || pass >= REFILLED_PASSES) return;
      live = live.filter((item) => refused.get(item.index) instanceof NodeNotEmptyError);
    }
  }

  /**
   * Empty the subtrees of a recursive chunk's nodes that lose their last link in it, as `unlink`
   * empties one, all in one walk. Should that fail, each subtree is emptied alone, so a failure is
   * its own target's.
   *
   * @returns the items whose subtrees are empty, or which keep theirs.
   */
  private async reapChunk(
    access: Access,
    items: (PlannedUnlink & { childId: NodeId })[],
    results: PromiseSettledResult<boolean>[],
  ): Promise<(PlannedUnlink & { childId: NodeId })[]> {
    const nodes = await this.readNodes([...items.map((item) => item.childId), ...items.map((item) => item.parent.id)]);
    // An entry of a sticky directory that the caller may not remove is refused before its subtree is emptied.
    items = items.filter((item) => {
      const [parent, node] = [nodes.get(item.parent.id), nodes.get(item.childId)];
      try {
        if (parent && node) assertStickyAllows(access, parent, node, item.path);
        return true;
      } catch (reason) {
        results[item.index] = { status: 'rejected', reason };
        return false;
      }
    });
    const taken = new Map<NodeId, number>();
    for (const item of items) taken.set(item.childId, (taken.get(item.childId) ?? 0) + 1);
    const linkCounts = await this.linkCountsIn([...taken.keys()]);
    const roots = new Map<NodeId, NodeEntry>();
    for (const item of items) {
      const count = linkCounts.get(item.childId) ?? 0;
      if (count > (taken.get(item.childId) ?? 0) || roots.has(item.childId)) continue;
      roots.set(item.childId, { id: item.childId, vfs: this, vfsAbsPath: join(item.parent.vfsAbsPath, item.name), absPath: item.path });
    }
    if (roots.size === 0) return items;

    try {
      await this.reapSubtrees(access, [...roots.values()]);
      return items;
    } catch {
      const failed = new Map<NodeId, unknown>();
      for (const root of roots.values()) {
        try {
          await this.reapSubtrees(access, [root]);
        } catch (reason) {
          failed.set(root.id, reason);
        }
      }
      return items.filter((item) => {
        const reason = failed.get(item.childId);
        if (reason !== undefined) results[item.index] = { status: 'rejected', reason };
        return reason === undefined;
      });
    }
  }

  /**
   * A chunk's unlinks, under its locks and in its transaction, as `detachEdge` makes one: each
   * check on every edge first — the parent writable and enterable, the edge still the one read, a
   * node losing its last link childless and no mount point — then one write of the edges and one
   * of the nodes left with none.
   *
   * @returns the indexes of the unlinks that deleted their node.
   */
  private async unlinkBatch(
    access: Access,
    mut: Mutation,
    items: (PlannedUnlink & { childId: NodeId })[],
    refused: Map<number, unknown>,
  ): Promise<Set<number>> {
    const childIds = [...new Set(items.map((item) => item.childId))];
    const nodes = await this.readNodes([...items.map((item) => item.parent.id), ...childIds], mut.tx);
    const edges = await this.namedEdges(items.map((item) => ({ parentId: item.parent.id, name: item.name })), mut.tx);
    const linkCounts = await this.linkCountsIn(childIds, mut.tx);

    const accepted: (PlannedUnlink & { childId: NodeId; parentNode: Node; node: Node })[] = [];
    for (const item of items) {
      try {
        const parentNode = nodes.get(item.parent.id);
        if (!parentNode) throw new NodeNotFoundError(dirname(item.path));
        assertAccess(access, parentNode, 'w');
        assertAccess(access, parentNode, 'x');
        const node = edges.get(edgeKey(item.parent.id, item.name)) === item.childId ? nodes.get(item.childId) : undefined;
        if (!node) throw new NodeNotFoundError(item.path);
        assertStickyAllows(access, parentNode, node, item.path);
        assertNotHidden(access, node, item.path);
        accepted.push({ ...item, parentNode, node });
      } catch (reason) {
        refused.set(item.index, reason);
      }
    }

    // A node goes once the batch takes its last edge, however many of them the batch takes.
    const taken = new Map<NodeId, number>();
    for (const item of accepted) taken.set(item.childId, (taken.get(item.childId) ?? 0) + 1);
    const going = [...taken].filter(([id, count]) => (linkCounts.get(id) ?? 0) <= count).map(([id]) => id);
    const children = going.length > 0 ? await this.childLinksIn(going, mut.tx) : new Map<NodeId, NodeChild[]>();
    const refusedNodes = new Map<NodeId, unknown>();
    for (const item of accepted) {
      if (!going.includes(item.childId)) continue;
      if ((children.get(item.childId)?.length ?? 0) > 0) {
        refusedNodes.set(item.childId, new NodeNotEmptyError(item.path));
      } else if (this.mountpoints.some((mount) => mount.point.id === item.childId)) {
        refusedNodes.set(item.childId, new NodeBusyError(item.path));
      }
    }
    const kept = accepted.filter((item) => {
      const reason = refusedNodes.get(item.childId);
      if (reason) refused.set(item.index, reason);
      return !reason;
    });
    if (kept.length === 0) return new Set();

    for (const item of kept) this.declareWrite(mut, item.node.type);
    const removed = kept.map((item) => ({ parentId: item.parent.id, name: item.name, id: item.childId }));
    if (this.store.unlinkChildren) {
      await this.store.unlinkChildren(access.uid, removed, mut.tx);
    } else {
      for (const edge of removed) await this.store.unlinkChild!(access.uid, edge.parentId, edge.id, edge.name, mut.tx);
    }

    const deleted = new Set(going.filter((id) => !refusedNodes.has(id)));
    if (deleted.size > 0) {
      if (this.store.deleteNodes) await this.store.deleteNodes(access.uid, [...deleted], mut.tx);
      else if (this.store.deleteNode) {
        for (const id of deleted) await this.store.deleteNode(access.uid, id, mut.tx);
      }
    }

    // A deleted node is announced once, under the last of its names to go; the others were unlinks.
    const lastName = new Map(kept.map((item) => [item.childId, item.index]));
    const deletedAt = new Set<number>();
    const storage: StorageRemoval[] = [];
    for (const item of kept) {
      const path = join(item.parent.vfsAbsPath, item.name);
      mut.emit('child-detached', item.parent.vfsAbsPath, item.parentNode, undefined, access.uid);

      if (!deleted.has(item.childId) || lastName.get(item.childId) !== item.index) {
        mut.linkChanged(path, item.childId);
        mut.audit(access, { op: 'unlink', node: item.node, path });
        continue;
      }
      deletedAt.add(item.index);

      const reg = this.regs[item.node.type as keyof VfsRegistries];
      if (reg) storage.push({ reg, id: this.store.pathAddressed ? path : item.childId, type: item.node.type, opts: this.tierOpts(item.node) });
      mut.emit('deleted', path, item.node, undefined, access.uid);
      mut.audit(access, { op: 'delete', node: item.node, path });
    }

    await this.deleteStorage(mut, storage);

    return deletedAt;
  }

  /** How many edges point at each node, read inside a transaction when one is given; batched when the store can. */
  private async linkCountsIn(ids: NodeId[], tx?: Transaction): Promise<Map<NodeId, number>> {
    const counts = new Map<NodeId, number>();
    if (this.store.getParentLinksMany) {
      for (const [id, links] of await this.store.getParentLinksMany(ids, tx)) counts.set(id, links.length);
      return counts;
    }
    for (const id of ids) {
      try {
        counts.set(id, (await this.store.getNode(id, tx)).props.count);
      } catch (error) {
        if (!(error instanceof NodeNotFoundError)) throw error;
      }
    }
    return counts;
  }

  /**
   * Remove a directory and everything under it with the store's `deleteTree`, for an access that
   * passes every check. Must be called with locks held on the directory and its parent. It is
   * announced and audited as the directory's own deletion, and nothing within it is: a tree of
   * tens of thousands of files goes in one store call rather than several per name.
   */
  private async deleteTree(access: Access, mut: Mutation, parentEntry: NodeEntry, entry: NodeEntry): Promise<boolean> {
    const parent = await this.entryNode(parentEntry, mut.tx);
    const node = await this.entryNode(entry, mut.tx);
    if (this.mountpoints.some((m) => m.point.id === node.id)) throw new NodeBusyError(entry.vfsAbsPath);

    this.declareWrite(mut, node.type);
    await this.store.deleteTree!(access.uid, node.id, mut.tx);

    mut.emit('child-detached', parentEntry.vfsAbsPath, parent, undefined, access.uid);
    mut.emit('deleted', entry.vfsAbsPath, node, undefined, access.uid);
    mut.audit(access, { op: 'delete', node, path: entry.vfsAbsPath });
    return true;
  }

  /**
   * Remove one hierarchy edge, deleting the node itself when its last link
   * goes. Must be called with locks held on both ids.
   *
   * The edge is the one from the parent to `nodeId` named by `nodePath`'s last
   * segment, so a node linked twice under one parent loses only that name. Without
   * a path, or when no edge carries its name, the parent's first edge to the node
   * goes.
   */
  private async detachEdge(
    access: Access,
    mut: Mutation,
    parentEntry: NodeEntry,
    nodeId: NodeId,
    nodePath?: NodePath,
  ): Promise<boolean> {
    const parent = await this.entryNode(parentEntry, mut.tx);
    assertAccess(access, parent, 'w');
    assertAccess(access, parent, 'x');

    const node = await this.store.getNode(nodeId, mut.tx);
    this.declareWrite(mut, node.type);

    const links = await this.store.getChildLinks(parent.id, { childId: nodeId }, mut.tx);
    const childInfo = links.find((link) => nodePath && link.name === basename(nodePath)) ?? links[0];
    if (!childInfo) {
      throw new NodeNotFoundError(nodePath || join(parentEntry.vfsAbsPath, nodeId));
    }

    const path = nodePath || join(parentEntry.vfsAbsPath, childInfo.name);
    assertStickyAllows(access, parent, node, join(parentEntry.absPath || parentEntry.vfsAbsPath, basename(path)));
    assertNotHidden(access, node, join(parentEntry.absPath || parentEntry.vfsAbsPath, basename(path)));

    const newCount = node.props.count - 1;

    // A final unlink of a node that still has children would orphan them. With
    // `recursive` the subtree was already drained, so children here arrived
    // since, and `unlink` empties it again.
    if (newCount <= 0 && (await this.store.getChildLinks(nodeId, undefined, mut.tx)).length > 0) {
      throw new NodeNotEmptyError(path);
    }

    // The node a mount stands on stays, as Unix answers `EBUSY`: the mount would remain listed with
    // no node left to unmount it by.
    if (newCount <= 0 && this.mountpoints.some((m) => m.point.id === nodeId)) {
      throw new NodeBusyError(path);
    }

    // Detach from the parent — one edge, not a rewrite of the directory
    await this.store.unlinkChild!(access.uid, parent.id, nodeId, childInfo.name, mut.tx);

    // Emit child-detached from parent first (pass parent node for type info)
    mut.emit('child-detached', parentEntry.vfsAbsPath, parent, undefined, access.uid);

    // Storage remains while another name still points at the node — it is
    // addressed by id, not by the path that just went. The store lowered the
    // link count with the edge.
    if (newCount > 0) {
      mut.linkChanged(join(parentEntry.vfsAbsPath, childInfo.name), nodeId);
      mut.audit(access, { op: 'unlink', node, path });
      return true;
    }

    if (this.store.deleteNode) {
      await this.store.deleteNode(access.uid, nodeId, mut.tx);
    }

    // Physical storage goes only with the node, not with one of its names.
    const reg = this.regs[node.type as keyof VfsRegistries];
    if (reg) {
      // A path-addressed store's registry takes the path within the mount
      const id = this.store.pathAddressed ? path : nodeId;
      await this.deleteStorage(mut, [{ reg, id, type: node.type, opts: this.tierOpts(node) }]);
    }

    mut.emit('deleted', path, node, undefined, access.uid);
    mut.audit(access, { op: 'delete', node, path });

    return true;
  }

  /**
   * Those of `ids` that are hidden from `access` now (`hidesHidden`, `itself`), or that hold a node
   * that is (`holds`), looked for below every node that is neither a file nor a softlink, as a
   * folder is moved with all it holds: what a file holds is its own, and a softlink is not followed.
   * None for an access that sees hidden things.
   */
  private async hiddenIn(access: Access, ids: NodeId[]): Promise<Map<NodeId, 'itself' | 'holds'>> {
    const found = new Map<NodeId, 'itself' | 'holds'>();
    if (ids.length === 0 || bypassesAccess(access)) return found;
    const opens = (node: Node) => node.type !== NODE_TYPE_FILE && !node.props.softlink;
    // Each node to look in, with the one of `ids` it is under; met again under another, it counts for the first.
    let frontier = new Map<NodeId, NodeId>();
    for (const [id, node] of await this.readNodes(ids)) {
      if (hidesHidden(access, node)) found.set(id, 'itself');
      else if (opens(node)) frontier.set(id, id);
    }
    const seen = new Set(frontier.keys());
    for (let depth = 0; frontier.size > 0 && depth <= MAX_PATH_DEPTH; depth++) {
      const next = new Map<NodeId, NodeId>();
      const parents = [...frontier.keys()].filter((id) => !found.has(frontier.get(id)!));
      for (let start = 0; start < parents.length; start += LIST_BATCH) {
        for (const [parentId, children] of await this.childrenOf(parents.slice(start, start + LIST_BATCH), new Map())) {
          const root = frontier.get(parentId)!;
          for (const child of children) {
            if (found.has(root)) break;
            if (hidesHidden(access, child.node)) found.set(root, 'holds');
            else if (child.childCount > 0 && opens(child.node) && !seen.has(child.node.id)) {
              seen.add(child.node.id);
              next.set(child.node.id, root);
            }
          }
        }
      }
      frontier = next;
    }
    return found;
  }

  /**
   * Refuse to empty `roots` before anything goes when the walk `levels` found what would stop it
   * part-way, or what the caller does not see: a node hidden from them (`hidesHidden`),
   * under any root, or a folder of the walk they may not empty — one they may not write and enter,
   * or a sticky one that keeps a node from them. Either names the root, as a hidden folder's own
   * path would give it away; a folder the caller sees is named itself. `walked` holds the props
   * of every node the walk met. An administrator that sees hidden things is refused nothing.
   */
  private async assertReapable(access: Access, roots: NodeEntry[], levels: (PlannedUnlink & { childId: NodeId })[][], walked: Map<NodeId, NodeProps>): Promise<void> {
    if (bypassesAccess(access)) return;
    const owners = [...await this.readNodes(roots.map((root) => root.id))].map(([id, node]) => [id, node.props] as const);
    const nodes = new Map<NodeId, { props: NodeProps }>([...owners, ...walked].map(([id, props]) => [id, { props }]));
    const named = (entry: NodeEntry) => entry.absPath || entry.vfsAbsPath;
    for (const root of roots) {
      const node = nodes.get(root.id);
      if (node && hidesHidden(access, node)) throw new NodeHoldsHiddenError(named(root), 'remove', true);
    }
    const rootOf = new Map<NodeId, NodeEntry>(roots.map((root) => [root.id, root]));
    for (const item of levels.flat()) {
      const root = rootOf.get(item.parent.id)!;
      if (!rootOf.has(item.childId)) rootOf.set(item.childId, root);
      const node = nodes.get(item.childId);
      if (node && hidesHidden(access, node)) throw new NodeHoldsHiddenError(named(root), 'remove');
    }
    for (const level of levels) {
      for (const item of level) {
        const root = rootOf.get(item.parent.id)!;
        const [parent, node] = [nodes.get(item.parent.id), nodes.get(item.childId)];
        if (!parent || !node) continue;
        const shown = verifyAccess(access, parent.props, 'r') ? named(item.parent) : named(root);
        if (!verifyAccess(access, parent.props, 'w')) throw accessDenied(access, shown, 'w');
        if (!verifyAccess(access, parent.props, 'x')) throw new NodeAccessDeniedError(shown, 'x');
        assertStickyAllows(access, parent, node, verifyAccess(access, node.props, 'r') ? item.path : named(root));
      }
    }
  }

  /**
   * Empty nodes of their descendants, deepest level first, in batches: the subtrees of all `roots`
   * are walked and removed together, so many small trees cost no more than one of their size.
   *
   * The subtrees are read a level at a time, `LIST_BATCH` directories per store read, then removed
   * from the bottom up, `WRITE_BATCH` edges per transaction as `unlinkMany` removes them. A node's
   * children lie a level below its deepest edge, so every directory losing its last link in a batch
   * is already empty.
   *
   * Deliberately **not** one transaction. A batch takes its whole lock set at
   * once, commits, and releases, holding nothing in between. One transaction
   * descending lock by lock would hold row locks for what it already deleted
   * while another writer takes a mutex it released, and Postgres cannot see a
   * JS mutex to break the resulting cycle. Batches make the cycle impossible
   * and keep row locks short enough that no one queues behind them.
   *
   * The cost is atomicity: a concurrent reader can see a half-emptied
   * directory, and a failure leaves the tree partly deleted. It stays reachable
   * throughout, so re-running the unlink finishes the job — which is what
   * `rm -r` does on a real filesystem anyway. What the caller may not remove is
   * found on the first walk, before anything goes (`assertReapable`), so only a
   * tree that changes while it drains is left partly deleted.
   *
   * The walk goes by **id**, so a softlink child is removed, never followed to
   * its target.
   */
  private async reapSubtrees(access: Access, roots: NodeEntry[]): Promise<void> {
    const childEntry = (parent: NodeEntry, name: string, id: NodeId): NodeEntry => ({
      id,
      vfs: this,
      vfsAbsPath: join(parent.vfsAbsPath, name),
      absPath: join(parent.absPath || parent.vfsAbsPath, name),
    });

    let stalled = 0;
    let removed: number | undefined;
    let moved = false;
    for (;;) {
      const levels: (PlannedUnlink & { childId: NodeId })[][] = [];
      const links = new Map<NodeId, number>();
      const walked = new Map<NodeId, NodeProps>();
      const checked = removed === undefined && !bypassesAccess(access);
      let frontier = roots;
      while (frontier.length > 0) {
        const level: (PlannedUnlink & { childId: NodeId })[] = [];
        const next: NodeEntry[] = [];
        for (let start = 0; start < frontier.length; start += LIST_BATCH) {
          const parents = frontier.slice(start, start + LIST_BATCH);
          const listings = await this.childrenOf(parents.map((parent) => parent.id), new Map());
          for (const parent of parents) {
            for (const child of listings.get(parent.id) ?? []) {
              const entry = childEntry(parent, child.name, child.node.id);
              if (checked) walked.set(child.node.id, child.node.props);
              level.push({ index: level.length, parent, name: child.name, path: entry.absPath!, childId: child.node.id });
              // A node is descended into once the walk has met every link it has, so all of them
              // go; one still linked from outside keeps its subtree, and only these edges go. A
              // link made while the tree drains is not defended against: only `ln` into a tree
              // mid-delete can make one.
              const met = (links.get(child.node.id) ?? 0) + 1;
              links.set(child.node.id, met);
              if (met === Math.max(child.node.props.count, 1)) next.push(entry);
            }
          }
        }
        if (level.length > 0) levels.push(level);
        frontier = next;
      }

      if (levels.length === 0) return;
      if (checked) await this.assertReapable(access, roots, levels, walked);

      // A pass that removed nothing found the tree changed under every edge it read, or a node
      // that refuses to go. Moves inside the tree can make a pass's whole reading stale, so a few
      // such passes in a row are retried; past that, another identical pass would spin.
      if (removed !== undefined) {
        stalled = removed > 0 ? 0 : stalled + 1;
        if (removed === 0 && (!moved || stalled >= STALLED_PASSES)) {
          throw new NodeInvalidOperationError(`cannot remove '${levels[0][0].parent.vfsAbsPath}': subtree changed during delete`);
        }
      }

      removed = 0;
      moved = false;
      for (const level of levels.toReversed()) {
        for (let start = 0; start < level.length; start += WRITE_BATCH) {
          const items = level.slice(start, start + WRITE_BATCH).map((item, index) => ({ ...item, index }));
          const refused = new Map<number, unknown>();
          await this.withTransaction(
            items.flatMap((item) => [item.parent.id, item.childId]),
            (mut) => this.unlinkBatch(access, mut, items, refused),
          );
          // Gone or moved since it was read, or repopulated: the next pass re-walks whatever is left.
          for (const reason of refused.values()) {
            if (reason instanceof NodeNotFoundError) moved = true;
            else if (!(reason instanceof NodeInvalidOperationError)) throw reason;
          }
          removed += items.length - refused.size;
        }
      }
    }
  }

  async copy<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    sourceRef: NodeReference,
    destParentRef: NodeReference,
    newName?: string,
    opts?: NodeResolveOptions & CopyOptions,
  ): Promise<Node<T>> {
    return await this.copyTree<T>(access, sourceRef, destParentRef, newName, opts);
  }

  /**
   * `copy`. With `onWritten`, which is called once the copy is written, the disk itself has the copy when this
   * returns, and nothing hears of it before.
   */
  private async copyTree<T extends NodeAttrs>(
    access: Access,
    sourceRef: NodeReference,
    destParentRef: NodeReference,
    newName?: string,
    opts?: NodeResolveOptions & CopyOptions,
    onWritten?: () => void,
  ): Promise<Node<T>> {
    const sourceEntry = await this.resolveEntry(access, sourceRef, opts);
    const destParentEntry = await this.resolveEntry(access, destParentRef, { follow: opts?.follow, write: true });

    this.assertMountWritable(destParentEntry);

    const sourceNode = await sourceEntry.vfs.get(access, sourceEntry.vfsAbsPath, opts);
    const targetName = newName ?? this.getNodeName(sourceNode, sourceEntry);

    // The whole source is read and checked before anything is written, so a refusal there leaves
    // the destination untouched.
    const plan = await this.planCopy(access, sourceNode, sourceEntry.vfsAbsPath, sourceEntry.vfs, targetName, opts, 0);

    const destVfs = destParentEntry.vfs;
    const destPath = join(destParentEntry.vfsAbsPath, targetName);

    // What is replaced is the name in the destination, a softlink there included, never its target.
    if (await destVfs.exists(access, destPath, { follow: false })) {
      if (!opts?.overwrite) {
        throw new NodeAlreadyExistsError(destParentEntry.id, targetName);
      }

      await destVfs.unlink(access, destPath, destParentEntry.vfsAbsPath, { recursive: true, follow: false });
    }

    // Nothing hears of the copy until its tree is whole: a file announced before its `metadata/`
    // is written reads as new to whatever indexes files, which then writes its own children
    // under it, such as a photo's `thumbnails/`, where the copy is about to write the source's.
    if (heldDeliveries.getStore()) return await this.writeCopyTree<T>(access, plan, sourceEntry.vfs, destVfs, destParentEntry.vfsAbsPath, destPath, onWritten);

    const held: (() => Promise<void>)[] = [];
    try {
      return await heldDeliveries.run(held, () => this.writeCopyTree<T>(access, plan, sourceEntry.vfs, destVfs, destParentEntry.vfsAbsPath, destPath, onWritten));
    } finally {
      for (const deliver of held) await deliver();
    }
  }

  /** Write a planned copy at `destPath` with its modes, or remove what was written when a write fails. */
  private async writeCopyTree<T extends NodeAttrs>(
    access: Access,
    plan: CopyPlan,
    sourceVfs: NodeVFS,
    destVfs: NodeVFS,
    destParentPath: NodePath,
    destPath: NodePath,
    onWritten?: () => void,
  ): Promise<Node<T>> {
    const written: CopyWritten[] = [];
    try {
      await this.writeCopy(access, plan, sourceVfs, destVfs, destParentPath, written);
      if (onWritten) {
        onWritten();
        // Before the modes go on, which may leave a file or a folder that EiN itself may not open on a mount
        if (destVfs instanceof LocalNodeVFS) await destVfs.syncCopied(written);
      }

      // A copy keeps the source's mode less the umask and the write bits a create there would not
      // give: group write only where the destination's group could write the parent, as in
      // `modeUnder`, and never others' write. A module's `etc/` file checked out 0664 lands in the
      // 0755 /etc as 0644. One made in a hidden folder stays hidden.
      // On the comments on what keeps what is said of it, everyone else's bits are the group `users`' instead.
      const destParent = await destVfs.get(access, destParentPath);
      const top = { ...written[0].copy, name: basename(destPath) };
      const isTopKept = isKeptComment({ ...destParent, name: basename(destParentPath) }, top);
      const sourceParent = isTopKept ? await sourceVfs.get(ADMIN_ACCESS, dirname(plan.sourcePath)).catch(() => undefined) : undefined;
      const from = sourceParent && isKeptComment({ ...sourceParent, name: basename(dirname(plan.sourcePath)) }, { ...plan.node, name: basename(plan.sourcePath) });
      const reach = this.copiedReach(written, destParent, destParentPath, from ? sourceParent : undefined);
      const dropped = 0o002 | (destParent.props.mode & 0o020 ? 0 : 0o020) | (access.umask ?? 0);

      // Modes and frozen state go on last, deepest first, once nothing more is written below them.
      for (const entry of [...written].reverse()) {
        const kept = reach.get(entry);
        const given = ((kept?.mode ?? entry.source.props.mode) & ~dropped) | (entry.copy.props.mode & MODE_HIDDEN);
        const props = kept ? keptAccess({ mode: given, acl: kept.acl }) : { mode: given };
        const { frozen } = entry.source.attrs;
        if (kept || props.mode !== entry.copy.props.mode || frozen) {
          entry.copy = await destVfs.update(access, entry.path, {
            follow: false,
            props,
            ...(frozen ? { attrs: { frozen } } : {}),
          });
        }
      }

      return written[0].copy as Node<T>;
    } catch (error) {
      // Only the names this copy made are removed, the deepest first: what someone else added to it meanwhile
      // stays, with the folders that is in. A create refused at the top leaves nothing behind. Whose the name is
      // by now is asked as the administrator: on a mount the caller may not be let read what they made.
      for (const { copy, path } of written.toReversed()) {
        try {
          if ((await destVfs.get(ADMIN_ACCESS, path, { follow: false })).id === copy.id) await destVfs.unlink(access, path, dirname(path), { follow: false });
        } catch (cleanupError) {
          if (!(cleanupError instanceof NodeNotFoundError)) logger.error('removing a failed copy failed', { error: cleanupError, path });
        }
      }
      throw error;
    }
  }

  /**
   * The mode and the list of each of `written`, a copy made in `parent`, that no visitor reads: a comment on
   * what keeps what is said of it, or below one (`isKeptComment`). They are what the copy would have if
   * visitors were let in (`unkeptAccess`): its source's mode, and the list it took where it was made.
   * `sourceKeptOn` is what the whole source is a comment on, when that keeps what is said of it.
   */
  private copiedReach(written: CopyWritten[], parent: Node, parentPath: NodePath, sourceKeptOn?: Node): Map<CopyWritten, { mode: number; acl: ModeACL[] }> {
    type Side = { node: Node; keptOn?: Node };
    const under = (side: Side | undefined, name: string, node: Node, childName: string): Side => ({
      node,
      keptOn: side?.keptOn ?? (side && isKeptComment({ ...side.node, name }, { ...node, name: childName }) ? side.node : undefined),
    });
    const sides = new Map<NodePath, { source?: Side; copy: Side }>([[parentPath, {
      ...(sourceKeptOn ? { source: { node: sourceKeptOn, keptOn: sourceKeptOn } } : {}),
      copy: { node: parent },
    }]]);
    const reach = new Map<CopyWritten, { mode: number; acl: ModeACL[] }>();
    // Parents come before their children.
    for (const entry of written) {
      const above = sides.get(dirname(entry.path));
      const [folder, name] = [basename(dirname(entry.path)), basename(entry.path)];
      const source = under(above?.source, folder, entry.source, name);
      const copy = under(above?.copy, folder, entry.copy, name);
      sides.set(entry.path, { source, copy });
      if (!copy.keptOn || entry.copy.props.softlink) continue;
      const { mode } = source.keptOn ? unkeptAccess(entry.source.props, source.keptOn.props) : entry.source.props;
      reach.set(entry, { mode, acl: unkeptAccess(entry.copy.props, copy.keptOn.props).acl });
    }
    return reach;
  }

  /**
   * Get the name of a node from its entry or find it in parent's children
   */
  private getNodeName<T extends NodeAttrs>(node: Node<T>, entry: NodeEntry): string {
    // Try to extract name from path
    if (entry.vfsAbsPath && entry.vfsAbsPath !== '/') {
      const parts = entry.vfsAbsPath.split('/').filter(Boolean);
      if (parts.length > 0) {
        return parts[parts.length - 1];
      }
    }
    // Fallback to node id
    return node.id;
  }

  /**
   * Read the tree a copy will write: every node readable, every node with children listable and
   * copied only with `recursive`, no deeper than `maxDepth`.
   */
  private async planCopy(
    access: Access,
    node: Node,
    sourcePath: NodePath,
    sourceVfs: NodeVFS,
    name: string,
    opts: CopyOptions | undefined,
    depth: number,
  ): Promise<CopyPlan> {
    assertEntryName(name);

    const maxDepth = opts?.maxDepth ?? 100;

    if (depth > maxDepth) {
      throw new NodeInvalidOperationError(`copy exceeded maximum depth of ${maxDepth}`);
    }

    assertAccess(access, node, 'r');

    // A softlink is copied as the link; what it names is not part of the tree.
    const children: CopyPlan[] = [];
    const count = node.props.softlink ? 0 : await sourceVfs.childCount(access, sourcePath, { all: true });
    if (count > 0) {
      if (!opts?.recursive) {
        throw new NodeInvalidOperationError(`cannot copy node '${name}' with children without recursive option`);
      }

      // A listing leaves out the children the caller may not read; copying the rest would leave a
      // copy that is missing them, so the copy is refused as an unreadable child refuses it.
      const listed = await sourceVfs.children(access, sourcePath);
      if (listed.length < count) throw new NodeAccessDeniedError(sourcePath, 'r');

      for (const child of listed) {
        assertEntryName(child.name, sourcePath);
        children.push(await this.planCopy(access, child.node, join(sourcePath, child.name), sourceVfs, child.name, opts, depth + 1));
      }
    }

    return { node, sourcePath, name, children };
  }

  /**
   * Create one copied node under `destParentPath`, then its content and children, recording every
   * node created in `written`, parents before their children. Each is created writable by its
   * owner alone, and searchable when it gets children, so what goes below it can be written; `copy`
   * sets the source's mode and frozen state afterwards.
   *
   * What was made from a node it is below is of that node's copy. A version, whose bytes are its own,
   * and a rendition copied without its file, which nothing makes again, are put on the safe tier, as
   * is what has its bytes there already: by their `sourceId` alone they would be on the volatile one, whose
   * files are made again.
   *
   * A volatile file whose bytes are gone, or are not as long as its node says, copied with the file it
   * was made from, becomes an empty one marked `lostAt`, as `volatile-check` leaves it, and is made again
   * there. Any other file without its bytes fails the copy: nothing would make it again, and a move by
   * copying would remove its source.
   */
  private async writeCopy(
    access: Access,
    plan: CopyPlan,
    sourceVfs: NodeVFS,
    destVfs: NodeVFS,
    destParentPath: NodePath,
    written: CopyWritten[],
  ): Promise<void> {
    const { frozen, ...attrs } = plan.node.attrs;
    const path = join(destParentPath, plan.name);
    const derived = plan.node.type === NODE_TYPE_FILE && isDerivedFile(attrs);
    const from = derived ? written.findLast((above) => above.source.id === attrs.sourceId && path.startsWith(`${above.path}/`))?.copy : undefined;
    if (from) attrs.sourceId = from.id;
    const isKept = derived && (frozen || !from || plan.node.props.tier === 'safe' ||
      (sourceVfs instanceof LocalNodeVFS && (await sourceVfs.contentOpts(plan.node)).tier === 'safe'));

    const copy = await destVfs.create(access, plan.node.type, destParentPath, plan.name, {
      // The group comes from the destination, as for any create.
      props: {
        mode: (plan.node.props.mode & ~0o022) | 0o200 | (plan.children.length > 0 ? 0o100 : 0),
        uid: access.uid,
        softlink: plan.node.props.softlink,
        ...(isKept ? { tier: 'safe' as const } : {}),
      },
      attrs,
    });
    written.push({ source: plan.node, copy, path });

    // Only byte-content node types carry content over; queue and log copy semantics are undefined
    if (CONTENT_COPY_TYPES.has(plan.node.type)) {
      const isMadeAgain = from !== undefined && mayBeLost(tierOf(this.tierOpts(copy)));
      const { size, lostAt, lostSize } = plan.node.attrs as FileAttrs;
      let lost: FileAttrs | undefined;
      try {
        const copied = await this.copyFileContent(access, plan.sourcePath, sourceVfs, path, destVfs);
        if (isMadeAgain && (size || lostAt) && copied !== (size || lostSize)) lost = await this.cutShort(access, plan, sourceVfs, copied);
      } catch (error) {
        if (!isMadeAgain || !(error instanceof ResourceNotFoundError) || !await this.isLost(access, plan.node, sourceVfs)) throw error;
        // One without a size was never written, or is marked already, which its attrs brought along.
        if (size) lost = plan.node.attrs as FileAttrs;
      }
      if (lost) {
        await destVfs.update<FileAttrs>(access, path, {
          follow: false,
          attrs: { size: 0, sha256: lost.sha256 ?? null, lostAt: new Date().toISOString(), lostSize: lost.size || (lost.lostSize ?? null) },
        });
      }
    }

    for (const child of plan.children) {
      await this.writeCopy(access, child, sourceVfs, destVfs, path, written);
    }
  }

  /** Whether `node` is a file whose bytes may be lost, and are on no tier. */
  private async isLost(access: Access, node: Node, vfs: NodeVFS): Promise<boolean> {
    if (node.type !== NODE_TYPE_FILE || !mayBeLost(tierOf(this.tierOpts(node)))) return false;
    const stat = (await vfs.statMany(access, [node.id])).get(node.id);
    return stat?.status === 'rejected' && stat.reason instanceof ResourceNotFoundError;
  }

  /**
   * The attrs of the volatile file `plan` copies, of which `copied` bytes were read, when its bytes are
   * not as long as its node says, or as it had them before it was marked lost. Undefined when they are,
   * as for one written since the copy was planned, whose new content was read. How lately the bytes
   * changed does not count: a writer still at it writes the source, never the copy.
   */
  private async cutShort(access: Access, plan: CopyPlan, vfs: NodeVFS, copied: number): Promise<FileAttrs | undefined> {
    if (!this.isVolatile(plan.node)) return undefined;
    const { id, attrs } = await vfs.get<FileAttrs>(access, plan.sourcePath, { follow: false });
    if (id !== plan.node.id || !(attrs.size || attrs.lostAt) || copied === (attrs.size || attrs.lostSize)) return undefined;
    return attrs;
  }

  /** Copy file content from source to destination by streaming, and answer how many bytes that was. */
  private async copyFileContent(
    access: Access,
    sourcePath: NodePath,
    sourceVfs: NodeVFS,
    destPath: NodePath,
    destVfs: NodeVFS,
  ): Promise<number> {
    const sourceHandle = await sourceVfs.open(access, sourcePath, { mode: 'r' });
    const destHandle = await destVfs.open(access, destPath, { mode: 'w' });

    let copied = 0;
    const counted = new TransformStream<Uint8Array, Uint8Array>({
      transform: (chunk, controller) => {
        copied += chunk.length;
        controller.enqueue(chunk);
      },
    });

    try {
      await sourceHandle.readable.pipeThrough(counted).pipeTo(destHandle.writable);
    } finally {
      await sourceHandle.close();
      await destHandle.close();
    }
    return copied;
  }

  async open(
    access: Access,
    ref: NodeReference,
    opts?: NodeResolveOptions & {
      mode?: ResourceMode;
      tx?: Transaction;
      port?: MessagePort;
    },
  ): Promise<ResourceHandleIf> {
    const mode = opts?.mode || 'r';
    const writes = mode.includes('w') || mode.includes('a') || mode.includes('+');
    // Writing to a device or a control operates it, as its writer's account may: an access showing
    // things as a group (`Access.showAs`) reaches it and is judged as that account, and the device's
    // driver is handed the access as it is, which reads what it is given to show. `/dev/null` is
    // written as the account too: what goes there changes nothing.
    // A mount is handed the entry its parent resolved, so the path is the entry's whole one.
    const target = typeof ref === 'string' ? ref : ref.absPath;
    const operator = writes && access.showAs !== undefined && target.startsWith(`${DEV_PATH}/`) ? withoutShowAs(access) : access;
    const entry = await this.resolveEntry(operator, ref, { ...opts, write: writes });

    // Reject writes into a read-only mount before delegating to its backend
    if (writes) {
      this.assertMountWritable(entry);
    }

    if (entry.vfs === this) {
      const tierCount = this.tierMoves.count;
      // Check access to the file based on the open mode
      const node = await this.entryNode(entry, opts?.tx);

      // Check read access for read modes
      if (mode.includes('r')) {
        assertAccess(access, node, 'r');
      }

      // Check write access for write/append modes
      if (writes) {
        const operates = node.type === NODE_TYPE_DEVICE || node.type === NODE_TYPE_NULL || (node.type === NODE_TYPE_CONTROL && !mode.includes('a'));
        assertAccess(operates ? operator : access, node, 'w');

        if (node.attrs.frozen) {
          throw new NodeFrozenError(node.id);
        }
      }

      // A queue's reader takes each entry it reads from the others, so opening one to read changes
      // it as an append does and needs write access too. Looking without taking is `queuePeek`.
      if (node.type === NODE_TYPE_QUEUE && !writes) {
        this.assertMountWritable(entry);
        assertAccess(access, node, 'w');
      }

      const reg = this.regs[node.type as keyof VfsRegistries];

      if (!reg) {
        throw new NodeNotSupportedError(node.type);
      }

      // A path-addressed store's registry takes the path within the mount
      const id = this.store.pathAddressed ? entry.vfsAbsPath : entry.id;

      // What is written to a device is raw input for its driver, what is written to a control a
      // value for it, and what is written over a device's track (`cat ride.gpx > /dev/etrex/position`)
      // fixes in a tracker's form: none is stored by the write as it came. Only a control's driver
      // appends to it (`a`), reporting the state the device then has; drivers run as services, the
      // administrator's. A track appended to (`>>`) takes EiN's own fixes, one a line, as any track does.
      const reporting = node.type === NODE_TYPE_CONTROL && mode.includes('a');
      const deviceTrack = node.type === 'track' && mode.includes('w') && dirname(dirname(entry.vfsAbsPath)) === DEV_PATH;
      if (writes && (node.type === NODE_TYPE_DEVICE || deviceTrack || (node.type === NODE_TYPE_CONTROL && !reporting))) {
        const sink = this.deviceSink;
        if (!sink) throw new NodeNotSupportedError(node.type);
        const path = entry.vfsAbsPath;
        const decoder = new TextDecoder();
        return new DeviceWriteHandle(id, this.tierOpts(node), mode, reg, async (bytes) => {
          if (node.type === NODE_TYPE_DEVICE) await sink.input(access, path, { bytes });
          else if (deviceTrack) await sink.fixes(access, path, { bytes });
          else await sink.command(access, path, decoder.decode(bytes));
        });
      }
      if (reporting && !bypassesAccess(access)) {
        throw new NodeAccessDeniedError(entry.vfsAbsPath, 'report a control state');
      }

      // A stream is live bytes: read from now on, or written by its one writer to whoever reads. A
      // mode that writes opens the writer, though it reads as well, as the shell's `>` (`w+`) does.
      if (node.type === NODE_TYPE_STREAM) return await reg.open(id, this.tierOpts(node) as any, writes ? 'w' : 'r');

      // A socket's owner listens on it, opening it to read; whoever may read and write it connects,
      // opening it in a mode that writes, and the listener is told who connected.
      if (node.type === NODE_TYPE_SOCKET) {
        if (!writes) {
          if (node.props.uid !== access.uid && !bypassesAccess(access)) throw new NodeAccessDeniedError(entry.vfsAbsPath, 'listen on a socket of someone else');
          return await reg.open(id, this.tierOpts(node) as any, 'r');
        }
        assertAccess(access, node, 'r');
        const peer = {
          uid: access.uid,
          gid: access.gid,
          ...(access.viaLink ? { link: access.viaLink } : {}),
        };
        return await reg.open(id, { ...this.tierOpts(node), peer, ...(opts?.port ? { port: opts.port } : {}) } as any, 'r+');
      }

      // A device's log or track keeps its history: writing one appends to it, `>` as `>>`.
      const endpoint = (node.type === NODE_TYPE_LOG || node.type === 'track') && DEVICE_ENDPOINT_RE.test(entry.vfsAbsPath);
      const opened = endpoint && mode.includes('w') ? mode.replace('w', 'a') as ResourceMode : mode;

      if (writes && node.type === NODE_TYPE_FILE) return await this.openFileToWrite(access, entry, node, id, tierCount, opened);

      const handle = await this.whereKept(node, (routing) => reg.open(id, routing as any, opened));

      // A position's shape is registry content with no attr describing it, so
      // the node is touched after the write to give subscribers an `updated`
      // event — with no attr changed, which is how a subscriber tells a moved
      // point from attr bookkeeping on the node.
      if (writes && node.type === NODE_TYPE_POSITION) {
        const path = entry.vfsAbsPath;
        return new ContentWriteHandle(handle, async () => {
          try {
            await this.update(access, path, { attrs: {} });
          } catch (error) {
            if (error instanceof NodeNotFoundError) logger.debug('position write report skipped, node deleted', { path });
            else logger.error('position write report failed', { error, path });
          }
        });
      }

      // A track's points are registry content too, and its handle stays itself
      // (callers test `instanceof TrackHandle`), so it reports a change of its
      // fixes through its own hook rather than a wrapper.
      if (writes && handle instanceof TrackHandle) {
        const path = entry.vfsAbsPath;
        handle.onChanged = async () => {
          try {
            await this.update(access, path, { attrs: {} });
          } catch (error) {
            if (error instanceof NodeNotFoundError) logger.debug('track change report skipped, node deleted', { path });
            else logger.error('track change report failed', { error, path });
          }
        };
      }

      return handle;
    }

    return await entry.vfs.open(access, entry, opts);
  }

  /**
   * Open the file `node` to write, tracking its size: `attrs.size` is recorded at each flush, so an
   * 'updated' event fires and followers (tail -f) can subscribe, not poll. `sha256` goes in the same
   * write, since it describes the content at the same moment as the length. A `null` means the handle
   * could not see the whole file in order (append, read-write, a seek) and the attr is cleared rather
   * than left stale.
   *
   * The registry notes the file before the open empties it, until the close is recorded: a stop in
   * between has the next `initialize` record what the file holds.
   *
   * @param read The node as it was read when `tierMoves.count` was `tierCount` (see `nodeToWrite`)
   */
  private async openFileToWrite(access: Access, entry: NodeEntry, read: Node, id: string, tierCount: number, mode: ResourceMode): Promise<ResourceHandleIf> {
    const reg = this.regs.file!;
    const path = entry.vfsAbsPath;
    const change = this.beginChange(read.id);
    let node = read;
    let routing = this.tierOpts(read);
    let handle: ResourceHandleIf;
    // What the file holds is to be read back and recorded at the close, unless a flush does it before
    let isOwed = false;
    try {
      node = await this.nodeToWrite(entry, read, tierCount);
      routing = await this.contentOpts(node);
      const noted = this.store.pathAddressed ? undefined : await reg.noteWrite?.(id, routing);
      isOwed = noted?.isOverdue ?? false;
      await change.note(noted?.settle);
      handle = await reg.open(id, routing, mode);
    } catch (error) {
      // Emptied and not opened after all, it no longer has the size its node says
      const { size } = await reg.stat(id, routing).catch(() => ({ size: undefined }));
      await change.end(!isOwed && size === (node.attrs.size ?? 0));
      throw error;
    }

    const startSize = await handle.size().catch(() => 0);
    const grows = modeFlags(mode).append && startSize > 0;
    let hasWritten = false;
    return new SizeTrackingHandle(handle, {
      onFlush: ({ size, sha256, head, final, unsynced }) =>
        this.recordChange(change, async () => {
          const isRead = change.shared && !this.store.pathAddressed;
          isOwed = isRead && !final;
          hasWritten = true;
          // An append is not read back, however large the file (see SizeTrackingHandle)
          const content = isRead ? await this.readContent(reg, id, routing, final && !grows && !unsynced) : { size, sha256, head };
          return await this.describeContent(access, path, node, content);
        }),
      onClosed: async (complete) => {
        if (complete && isOwed) {
          await this.recordChange(change, async () => await this.describeContent(access, path, node, await this.readContent(reg, id, routing, !(grows && hasWritten))));
        }
        // The size of a deleted file cannot be told, and need not be
        await change.end(complete || await this.isGone(node.id));
      },
    }, startSize);
  }

  async holdForWriting(access: Access, ref: NodeReference, opts?: NodeResolveOptions): Promise<{ path?: string; release(): Promise<void> }> {
    const entry = await this.resolveEntry(access, ref, { ...opts, write: true });
    this.assertMountWritable(entry);
    if (entry.vfs !== this) return await entry.vfs.holdForWriting(access, entry, opts);

    const reg = this.regs.file;
    const tierCount = this.tierMoves.count;
    const read = await this.entryNode(entry);
    assertAccess(access, read, 'w');
    if (read.attrs.frozen) throw new NodeFrozenError(read.id);
    if (read.type !== NODE_TYPE_FILE || !reg) throw new NodeNotSupportedError(read.type);

    const change = this.beginChange(read.id);
    // What the program wrote is not known here, so a note of another change stays for the next start
    const release = () => change.end(false);
    try {
      const node = await this.nodeToWrite(entry, read, tierCount);
      const stat = await reg.stat(this.store.pathAddressed ? entry.vfsAbsPath : entry.id, await this.contentOpts(node));
      return { ...(typeof stat.path === 'string' && stat.path ? { path: stat.path } : {}), release };
    } catch (error) {
      await change.end(true);
      throw error;
    }
  }

  /** Begin a change of the content of the file `id`. Its note is removed once the event of it is not held for the boot. */
  private beginChange(id: NodeId): ContentChange {
    return this.contentChanges.begin(id, async (settle) => {
      await this.routerManager.onRelease(settle).catch((error) => logger.warn('the note of new content is left for the next start', { error, id }));
    });
  }

  /** `change.record`, with the events of `work` delivered once it is over: a handler of one may write the same file. */
  private async recordChange(change: ContentChange, work: () => Promise<boolean>): Promise<void> {
    if (heldDeliveries.getStore()) return await change.record(work);

    const held: (() => Promise<void>)[] = [];
    try {
      await heldDeliveries.run(held, () => change.record(work));
    } finally {
      for (const deliver of held) await deliver();
    }
  }

  /** Whether the node `id` of this store has been deleted; false when that cannot be told. */
  private async isGone(id: NodeId): Promise<boolean> {
    return !this.store.pathAddressed && !await this.store.exists(id).catch(() => true);
  }

  /** What the file `id` holds, for {@link describeContent}: with `whole`, its bytes are read for their hash and type. */
  private async readContent(reg: FileRegistryIf, id: string, routing: NodeAttrs, whole: boolean): Promise<FileContent> {
    try {
      if (!whole) return { size: (await reg.stat(id, routing)).size, sha256: null };
      const { size, sha256, mimetype } = await reg.statX(id, routing);
      return { size, sha256, mimetype };
    } catch (error) {
      return { error };
    }
  }

  /**
   * Record on the file `node`, opened at `path`, what its content now is: its size, its hash, null when that
   * is not known, and when it was written.
   *
   * The mimetype was guessed at creation, usually from a name alone; from `head`, the content's
   * first bytes, it can be sniffed. Only an untyped node is touched — a stored `image/x-canon-cr2`,
   * from the name or from exiftool, knows more than the sniffer ever will.
   *
   * @returns whether that is recorded, or there is no node left to have it; a failure is logged
   */
  private async describeContent(
    access: Access,
    path: NodePath,
    node: Node,
    content: FileContent,
  ): Promise<boolean> {
    try {
      if ('error' in content) throw content.error;
      const { size, sha256, head, mimetype } = content;
      const attrs = this.contentAttrs(node, size, sha256);
      if (isUntypedMimetype((node.attrs as { mimetype?: string }).mimetype)) {
        if (head && head.length > 0) attrs.mimetype = await getMimeFromBuffer(head, path);
        else if (mimetype && size > 0) attrs.mimetype = refineMimeByName(mimetype, path);
      }
      let ref: NodeReference = path;
      if (!this.store.pathAddressed) {
        // The file may have been renamed while it was written, and its path be another's by now
        const there = await this.resolvePath(access, path, { write: true }).catch((error) => {
          if (error instanceof NodeNotFoundError) return undefined;
          throw error;
        });
        const entry = there?.id === node.id ? there : await this.entryOf(node.id);
        if (!entry) throw new NodeNotFoundError(node.id);
        ref = entry;
      }
      await this.update(access, ref, { attrs });
      return true;
    } catch (error) {
      // The file can be removed while it is being written; its bookkeeping goes with it.
      if (await this.isGone(node.id)) {
        logger.debug('size tracking skipped, node deleted', { path });
        return true;
      }
      if (error instanceof NodeNotFoundError && this.store.pathAddressed) logger.debug('size tracking skipped, node deleted', { path });
      else logger.error('size tracking update failed', { error, path });
      return false;
    }
  }

  async rewrite(
    access: Access,
    ref: NodeReference,
    change: (text: string) => string | undefined | Promise<string | undefined>,
    opts?: NodeResolveOptions,
  ): Promise<boolean> {
    const entry = await this.resolveEntry(access, ref, { ...opts, write: true });
    this.assertMountWritable(entry);
    if (entry.vfs !== this) return await entry.vfs.rewrite(access, entry, change, opts);

    return await this.rewriteLocks.withLocks([entry.id], async () => {
      const tierCount = this.tierMoves.count;
      const read = await this.entryNode(entry);
      assertAccess(access, read, 'r');
      assertAccess(access, read, 'w');
      if (read.attrs.frozen) throw new NodeFrozenError(read.id);
      const reg = this.regs.file;
      if (read.type !== NODE_TYPE_FILE || !reg) throw new NodeNotSupportedError(read.type);

      const id = this.store.pathAddressed ? entry.vfsAbsPath : entry.id;
      // A node is committed before its storage is made, so a new file may have none yet: it reads as
      // empty, and `replace` makes it. One the node knows a size of has lost its storage: `open` says so,
      // except on a tier whose content may be lost, which is made again from elsewhere and reads as empty too.
      let before = '';
      if ((read.attrs.size && !mayBeLost(tierOf(this.tierOpts(read)))) || await reg.exists(id)) {
        const handle = await this.whereKept(read, (routing) => reg.open(id, routing, 'r'));
        try {
          before = await new Response(handle.readable).text();
        } finally {
          await handle.close();
        }
      }

      const after = await change(before);
      if (after === undefined || after === before) return false;

      const bytes = new TextEncoder().encode(after);
      const contentChange = this.beginChange(read.id);
      try {
        // Before the node's lock is taken, which a move to another tier holds until it is over
        const node = await this.nodeToWrite(entry, read, tierCount);
        const routing = await this.contentOpts(node);
        // Under the node's lock, which a delete holds: content put in after it would belong to no node.
        await contentChange.note(
          await this.lockManager.withLocks([entry.id], async () => {
            await this.entryNode(entry);
            return await reg.replace(id, bytes, routing);
          }),
        );
        const hasher = createSha256();
        hasher.update(bytes);
        const content = { size: bytes.length, sha256: hasher.hex(), head: bytes.subarray(0, MIME_SAMPLE_BYTES) };
        await this.recordReplaced(access, entry, node, id, routing, contentChange, content);
      } finally {
        await contentChange.end(true);
      }
      return true;
    });
  }

  async replace(access: Access, ref: NodeReference, content: Content, opts?: NodeResolveOptions): Promise<void> {
    const entry = await this.resolveEntry(access, ref, { ...opts, write: true });
    this.assertMountWritable(entry);
    if (entry.vfs !== this) return await entry.vfs.replace(access, entry, content, opts);

    await this.rewriteLocks.withLocks([entry.id], async () => {
      const tierCount = this.tierMoves.count;
      const read = await this.entryNode(entry);
      assertAccess(access, read, 'w');
      if (read.attrs.frozen) throw new NodeFrozenError(read.id);
      const reg = this.regs.file;
      if (read.type !== NODE_TYPE_FILE || !reg) throw new NodeNotSupportedError(read.type);

      const id = this.store.pathAddressed ? entry.vfsAbsPath : entry.id;
      const hasher = createSha256Stream();
      const head = new Uint8Array(MIME_SAMPLE_BYTES);
      let size = 0;
      const described = async function* () {
        for await (const chunk of contentChunks(content)) {
          if (size < head.length) head.set(chunk.subarray(0, head.length - size), size);
          size += chunk.length;
          hasher.update(chunk);
          yield chunk;
        }
      };
      const change = this.beginChange(read.id);
      let isTold = true;
      try {
        const node = await this.nodeToWrite(entry, read, tierCount);
        const routing = await this.contentOpts(node);
        await change.note(await reg.replace(id, ReadableStream.from(described()), routing));
        isTold = false;
        // Not under the node's lock, which would hold up every write of it while a large file is
        // copied: one deleted meanwhile takes what was put in for it along.
        await this.entryNode(entry).catch(async (error) => {
          if (error instanceof NodeNotFoundError) {
            await reg.delete(id, routing);
            isTold = true;
          }
          throw error;
        });
        const sha256 = await hasher.peekHex().catch(() => null);
        await this.recordReplaced(access, entry, node, id, routing, change, { size, sha256, head: head.subarray(0, Math.min(size, head.length)) });
        // While the registry's note stands: a power cut before this has the next start record what the file holds
        await reg.syncName?.(id, routing);
        isTold = true;
      } finally {
        hasher.free();
        await change.end(isTold);
      }
    });
  }

  /** Record that `content` was put in the file `node`, or what it holds when something else wrote it meanwhile. */
  private async recordReplaced(access: Access, entry: NodeEntry, node: Node, id: string, routing: NodeAttrs, change: ContentChange, content: FileContent): Promise<void> {
    await this.recordChange(change, async () => {
      const isRead = change.shared && !this.store.pathAddressed;
      return await this.describeContent(access, entry.vfsAbsPath, node, isRead ? await this.readContent(this.regs.file!, id, routing, true) : content);
    });
  }

  async moveToSafe(access: Access, ref: NodeReference, opts?: NodeResolveOptions & { dryRun?: boolean; id?: NodeId }): Promise<'safe' | 'volatile'> {
    const entry = await this.resolveEntry(access, ref, { ...opts, write: !opts?.dryRun });
    if (!opts?.dryRun) this.assertMountWritable(entry);
    if (entry.vfs !== this) return await entry.vfs.moveToSafe(access, entry, opts);
    if (!isAdmin(access)) throw new NodeAccessDeniedError(entry.vfsAbsPath, 'move to another storage tier');
    if (opts?.id !== undefined && opts.id !== entry.id) throw new NodeNotFoundError(opts.id);

    // Turns with `rewrite` and `replace`, and not under the node's lock while a large file is copied.
    return await this.rewriteLocks.withLocks([entry.id], async () => {
      // Before the node is read: who writes the file from here on waits for the copy
      using copy = opts?.dryRun ? undefined : this.tierMoves.beginCopy(entry.id, 'safe');
      const isWritten = this.contentChanges.isChanging(entry.id);
      const node = await this.entryNode<FileAttrs>(entry);
      const reg = this.regs.file;
      if (node.type !== NODE_TYPE_FILE || !(reg instanceof TieredFileRegistry) || this.store.pathAddressed || !this.store.updateNode) {
        throw new NodeNotSupportedError(node.type);
      }
      const routing = this.tierOpts(node);
      const { tier } = node.props;
      if (tier !== undefined && tier !== 'safe') throw new NodeTierImmutableError(node.id);
      // Recorded already, only what a stop left of its move on the volatile tier is looked at.
      if (tier === 'safe' && !await reg.statVolatile(node.id)) return 'safe';

      const known = { size: Number(node.attrs.size ?? 0), sha256: node.attrs.sha256 };
      if (isWritten || this.contentChanges.isChanging(node.id)) throw new NodeBytesHeldError('it is being written');
      const from = await reg.locate(node.id, routing, known);
      if (!from) throw new ResourceNotFoundError(node.id);
      if (opts?.dryRun) return from;

      let copied: FileStat | undefined;
      // Until the node names the safe tier, who writes the file goes on doing so where its bytes are
      if (from === 'volatile') this.tierMoves.copying.set(node.id, { id: node.id, from, to: 'safe' });
      try {
        if (from === 'volatile') copied = await reg.copyToSafe(node.id, routing, known);
        // Before the node says so, which would hide a copy lost with the power.
        await reg.syncSafe(node.id);
        // Before the event is delivered: who hears it may write the file
        copy?.end();
        await this.withTransaction([node.id], async (mut) => {
          this.beginSwitch(mut, node.id);
          const current = await this.store.getNode<FileAttrs>(node.id, mut.tx);
          const { size, sha256, frozen, sourceId } = current.attrs;
          const now = copied && await reg.statVolatile(node.id);
          if (
            size !== node.attrs.size || sha256 !== node.attrs.sha256 || frozen !== node.attrs.frozen || sourceId !== node.attrs.sourceId ||
            now?.size !== copied?.size || now?.mtime !== copied?.mtime
          ) {
            throw new NodeInvalidOperationError(`file changed while its bytes were moved: ${node.id}`);
          }
          // The move has happened then: bytes left on the volatile tier only take room.
          mut.afterCommit(() => this.dropMoved(reg, node.id, copied !== undefined));
          // The bytes are read-only while it is frozen, which a stop may have come before.
          await reg.touch(node.id, this.tierOpts({ ...current, props: { ...current.props, tier: 'safe' } }));
          if (current.props.tier === 'safe') return;
          this.declareWrite(mut, node.type);
          this.tierChanged(access, mut, entry, current, await this.store.updateNode!<FileAttrs>(access.uid, node.id, { tier: 'safe' }, undefined, mut.tx));
        });
      } catch (error) {
        // Any other error may be of a transaction that was committed, or is yet to be: both copies stay.
        const refused = error instanceof NodeBytesHeldError || error instanceof NodeInvalidOperationError || error instanceof NodeNotFoundError;
        if (copied && refused) {
          await this.dropUnusedCopy(reg, node.id).catch((dropError) => logger.error('removing an unused copy failed', { error: dropError, nodeId: node.id }));
        }
        throw error;
      } finally {
        this.tierMoves.copying.delete(node.id);
      }
      return from;
    });
  }

  /** Removes what the volatile tier still has of the file `id`, whose node names the safe tier (see `dropVolatile`). A failure is logged. */
  private async dropMoved(reg: TieredFileRegistry, id: NodeId, isSame = false): Promise<void> {
    await reg.dropVolatile(id, isSame).catch((error) => logger.error('removing moved bytes from the volatile tier failed', { error, nodeId: id }));
  }

  /** What follows a change of the tier of `node` alone: its record, and its event, which starts no pipeline, as the content is the same. */
  private tierChanged(access: Access, mut: Mutation, entry: NodeEntry, previousNode: Node, node: Node): void {
    mut.emit('updated', entry.vfsAbsPath, node, previousNode, access.uid, undefined, true);
    mut.audit(access, { op: 'update', node, path: entry.vfsAbsPath, previousNode });
  }

  async moveToTier(access: Access, ref: NodeReference, to: FileTier, opts?: NodeResolveOptions & MoveToTierOptions): Promise<MovedToTier> {
    const entry = await this.resolveEntry(access, ref, { ...opts, write: !opts?.dryRun });
    if (!opts?.dryRun) this.assertMountWritable(entry);
    if (entry.vfs !== this) return await entry.vfs.moveToTier(access, entry, to, opts);
    if (!isAdmin(access)) throw new NodeAccessDeniedError(entry.vfsAbsPath, 'move to another storage tier');
    if (opts?.id !== undefined && opts.id !== entry.id) throw new NodeNotFoundError(opts.id);

    // Turns with `rewrite` and `replace`, and not under the node's lock while a large file is copied.
    return await this.rewriteLocks.withLocks([entry.id], async () => {
      const { id } = entry;
      const reg = this.regs.file;
      const first = await this.entryNode<FileAttrs>(entry);
      if (first.type !== NODE_TYPE_FILE || !(reg instanceof TieredFileRegistry) || this.store.pathAddressed || !this.store.updateNode) {
        throw new NodeNotSupportedError(first.type);
      }
      if (!opts?.dryRun) await this.settleEarlierMove(reg, id, to);
      // Settling one may leave its first tier to those who still have the file open there
      if (this.tierMoves.read.has(id)) throw new NodeBytesHeldError('it was moved already, and is still being read where it was');

      // Before the node is read: who writes the file there from here on waits for the copy
      using copy = opts?.dryRun ? undefined : this.tierMoves.beginCopy(id, to);
      const isWritten = this.contentChanges.isChanging(id);
      const node = await this.entryNode<FileAttrs>(entry);
      const routing = await this.contentOpts(node);
      const from = tierOf(routing);
      const { sha256, writtenAt, lostAt } = node.attrs;
      const known = { size: Number(node.attrs.size ?? 0), sha256 };
      if (from === to && tierOf(this.tierOpts(node)) === to) return { from, size: known.size, outcome: 'there' };
      // After a stop, what such a node names could not be told from where a move has put its bytes
      if (from !== to && (node.props.tier ?? from) !== from) {
        throw new NodeInvalidOperationError(
          `its node names the ${node.props.tier} tier and its bytes are on the ${from} tier: move it to the ${from} tier first, which records that`,
        );
      }

      if (isWritten || this.contentChanges.isChanging(id)) throw new NodeBytesHeldError('it is being written');
      const stored = await reg.statOn(id, from);
      if (lostAt && known.size === 0 || !stored && known.size > 0) throw new ResourceNotFoundError(id);
      if (stored && stored.size !== known.size) {
        throw new NodeInvalidOperationError(`its node says ${known.size} bytes, and the ${from} tier has ${stored.size}`);
      }
      const isElsewhere = stored !== undefined && from !== to && !await reg.isOnePlace(id, from, to);
      if (isElsewhere) {
        const shared = opts?.shared ? undefined : await reg.sharedOn(id, from, to);
        if (shared) throw new NodeBytesHeldError(shared);
        await reg.assertFree(id, from, to, known);
      }
      const answer: MovedToTier = { from, size: known.size, outcome: isElsewhere ? 'moved' : 'recorded' };
      if (opts?.dryRun) return answer;

      const move: TierMove = { id, from, to };
      let copied: FileStat | undefined;
      if (isElsewhere) {
        await this.store.recordTierMove?.(move);
        this.tierMoves.copying.set(id, move);
        try {
          const mtime = writtenAt ? Date.parse(writtenAt) : node.props.modtime.timestamp;
          copied = await reg.copyTo(id, from, to, routing, known, { mtime, signal: opts?.signal });
        } catch (error) {
          await this.undoTierMove(reg, move);
          throw error;
        }
      }
      // Before the event is delivered: who hears it may write the file
      copy?.end();
      try {
        await this.switchTier(access, entry, reg, node, move, copied);
      } catch (error) {
        if (copied) {
          // Any other error may be of a transaction that was committed, or is yet to be: both copies stay.
          if (error instanceof NodeBytesHeldError || error instanceof NodeNotFoundError) await this.undoTierMove(reg, move);
          else this.tierMoves.unsettled.set(id, move);
        }
        throw error;
      } finally {
        this.tierMoves.copying.delete(id);
      }
      return answer;
    });
  }

  async recordTier(access: Access, ref: NodeReference, opts?: NodeResolveOptions & { dryRun?: boolean; id?: NodeId }): Promise<'safe' | 'volatile' | undefined> {
    const entry = await this.resolveEntry(access, ref, { ...opts, write: !opts?.dryRun });
    if (!opts?.dryRun) this.assertMountWritable(entry);
    if (entry.vfs !== this) return await entry.vfs.recordTier(access, entry, opts);
    if (!isAdmin(access)) throw new NodeAccessDeniedError(entry.vfsAbsPath, 'record the storage tier');
    if (opts?.id !== undefined && opts.id !== entry.id) throw new NodeNotFoundError(opts.id);

    // Turns with `rewrite`, `replace` and the moves, and not under the node's lock while a large file is read.
    return await this.rewriteLocks.withLocks([entry.id], async () => {
      const { id } = entry;
      const node = await this.entryNode<FileAttrs>(entry);
      const reg = this.regs.file;
      if (node.type !== NODE_TYPE_FILE || !(reg instanceof TieredFileRegistry) || this.store.pathAddressed || !this.store.updateNode) return undefined;
      const routing = this.tierOpts(node);
      const from = tierOf(routing);
      if (from === 'db') return undefined;

      if (this.contentChanges.isChanging(id)) throw new NodeBytesHeldError('it is being written');
      const known = { size: Number(node.attrs.size ?? 0), sha256: node.attrs.sha256 };
      const to = from === 'safe' ? 'volatile' : 'safe';
      const there = await reg.statOn(id, to);
      if (!there?.size || await reg.isOnePlace(id, from, to)) return undefined;
      const isKnownOn = async (tier: FileTier, size: number | undefined) =>
        size === known.size && (!known.sha256 || (await reg.statX(id, { ...routing, tier } as NodeAttrs)).sha256 === known.sha256);
      const own = await reg.statOn(id, from);
      if (own && await isKnownOn(from, own.size)) return undefined;
      if (!await isKnownOn(to, there.size)) {
        // What its own tier has is then what there is to tell of
        if (own?.size) return undefined;
        throw new NodeInvalidOperationError(`the ${from} tier does not have the bytes its node tells of, and the ${to} tier has others, of ${there.size} bytes`);
      }
      if (opts?.dryRun) return to;

      // The bytes are read-only while it is frozen, which the node may not have been when they were moved
      const marked = async (current: Node) => void await reg.touch(id, this.tierOpts({ ...current, props: { ...current.props, tier: to } }));
      await this.switchTier(access, entry, reg, node, { id, from, to }, undefined, marked);
      const unsettled = this.tierMoves.unsettled.get(id);
      if (unsettled) await this.settleTierMove(reg, unsettled);
      return to;
    });
  }

  /**
   * Has the node of `move` name the other tier, which has the bytes by now, and the first one lose them:
   * `copied` is what that had when they were copied, undefined when it is the same place. Refused for a
   * file that is being written, or that is not as it was when it was read as `node`. `before` runs under the
   * node's lock, once nothing refuses it.
   */
  private async switchTier(
    access: Access,
    entry: NodeEntry,
    reg: TieredFileRegistry,
    node: Node<FileAttrs>,
    move: TierMove,
    copied: FileStat | undefined,
    before?: (current: Node) => Promise<void>,
  ): Promise<void> {
    const { id, from, to } = move;
    // Asked and begun in one go: who opens the file to write from here on waits for the end
    if (this.contentChanges.isChanging(id)) throw new NodeBytesHeldError('it is being written');
    const end = this.tierMoves.begin(id);
    try {
      await this.withTransaction([id], async (mut) => {
        const current = await this.store.getNode<FileAttrs>(id, mut.tx);
        const now = copied && await reg.statOn(id, from);
        const isSame = (['size', 'sha256', 'writtenAt', 'frozen', 'sourceId'] as const).every((name) => current.attrs[name] === node.attrs[name]);
        if (!isSame || current.props.tier !== node.props.tier || now?.size !== copied?.size || now?.mtime !== copied?.mtime) {
          throw new NodeBytesHeldError('it was changed while its bytes were moved');
        }
        await before?.(current);
        this.declareWrite(mut, node.type);
        this.tierChanged(access, mut, entry, current, await this.store.updateNode!<FileAttrs>(access.uid, id, { tier: to }, undefined, mut.tx));
        mut.afterCommit(async () => {
          if (copied) await this.leaveTier(reg, move);
          // Before the event is delivered: who hears it may write the file
          end();
        });
      });
    } finally {
      end();
    }
  }

  /**
   * Removes the bytes on the first tier of `move`, whose node names another, and then its record. Those
   * that someone has open stay until they are closed, which is not waited for. Nothing here throws: what
   * fails is left to the next `initialize`.
   */
  private async leaveTier(reg: TieredFileRegistry, move: TierMove): Promise<void> {
    const { isRead, gone } = reg.retireOn(move.id, move.from);
    if (isRead) this.tierMoves.read.set(move.id, move);
    const over = (async () => {
      try {
        await gone;
        await this.store.clearTierMoves?.([move.id]);
        this.tierMoves.unsettled.delete(move.id);
      } catch (error) {
        if (this.closed) return;
        this.tierMoves.unsettled.set(move.id, move);
        logger.error('removing moved bytes from the tier they left failed', { error, ...move });
      } finally {
        this.tierMoves.read.delete(move.id);
      }
    })();
    if (!isRead) await over;
  }

  /** Has an earlier move of the file `id` over before it is moved to the tier `to`, or throws. */
  private async settleEarlierMove(reg: TieredFileRegistry, id: NodeId, to: FileTier): Promise<void> {
    const move = this.tierMoves.unsettled.get(id);
    if (!move) return;
    const node = await this.store.getNode(id);
    // That it names the tier it was moved to is committed; that it does not may be about to change
    if (node.props.tier === move.to) await this.settleTierMove(reg, move);
    else if (move.to !== to) throw new NodeBytesHeldError(`its move to the ${move.to} tier failed part-way, and is settled when EiN starts again`);
  }

  /** Removes what a `move` that was refused left on the tier it was to go to. A failure is logged, and left to the next `initialize`. */
  private async undoTierMove(reg: TieredFileRegistry, move: TierMove): Promise<void> {
    try {
      await this.settleTierMove(reg, move, true);
    } catch (error) {
      this.tierMoves.unsettled.set(move.id, move);
      logger.error('removing an unused copy failed', { error, ...move });
    }
  }

  /**
   * Leaves the bytes of `move` on one tier: the one its node names, which a move records on every node it
   * is done with, so the first tier for a node that names none. That is seen to have them before the others
   * lose them: as many as the node says, or any at all on the first tier, which may have been written
   * since. All of them go with a node that is gone.
   * @param isOwn The move was made just now, so the first tier is known to have had the bytes
   * @returns whether the move is settled; its record stays when it is not
   */
  private async settleTierMove(reg: TieredFileRegistry, move: TierMove, isOwn = false): Promise<boolean> {
    const { id, from, to } = move;
    return await this.lockManager.withLocks([id], async () => {
      const node = await this.store.getNode<FileAttrs>(id).catch((error) => {
        if (error instanceof NodeNotFoundError) return undefined;
        throw error;
      });
      if (!node) {
        await reg.delete(id);
        await this.store.clearTierMoves?.([id]);
        this.tierMoves.unsettled.delete(id);
        return true;
      }

      const tier = node.props.tier ?? from;
      if (!(isOwn && tier === from)) {
        const size = Number(node.attrs.size ?? 0);
        const held = await reg.statOn(id, tier);
        if ((held?.size ?? 0) !== size && !(tier === from && held?.size)) {
          logger.warn('a file has other bytes than its node says, so what a move between storage tiers left is kept', { ...move, tier, size, held: held?.size });
          this.tierMoves.unsettled.set(id, move);
          return false;
        }
      }
      if (tier !== to && !await reg.isOnePlace(id, to, tier)) await reg.retireOn(id, to).gone;
      // The copy may have come after an update that froze the file there
      if (isOwn && tier === to) await reg.touch(id, this.tierOpts(node));
      if (tier !== from && !await reg.isOnePlace(id, from, tier)) {
        await this.leaveTier(reg, move);
      } else {
        await this.store.clearTierMoves?.([id]);
        this.tierMoves.unsettled.delete(id);
      }
      return true;
    });
  }

  /** Finish or undo the moves between storage tiers that a stop cut short. A failure is logged, and the next `initialize` tries again. */
  private async finishTierMoves(): Promise<void> {
    const reg = this.regs.file;
    if (!(reg instanceof TieredFileRegistry) || this.store.pathAddressed) return;
    for (const move of await this.store.pendingTierMoves?.() ?? []) {
      try {
        if (await this.settleTierMove(reg, move)) logger.info('settled a move between storage tiers that was cut short', { ...move });
      } catch (error) {
        this.tierMoves.unsettled.set(move.id, move);
        logger.error('a move between storage tiers that was cut short is not settled', { error, ...move });
      }
    }
  }

  /**
   * After a move to the safe tier that was refused: removes the copy there when the node reads the
   * volatile tier, and all storage of a file deleted meanwhile. One that is read there is as writable as its node says.
   */
  private async dropUnusedCopy(reg: TieredFileRegistry, id: NodeId): Promise<void> {
    await this.lockManager.withLocks([id], async () => {
      let node: Node;
      try {
        node = await this.store.getNode(id);
      } catch (error) {
        if (!(error instanceof NodeNotFoundError)) throw error;
        await reg.delete(id);
        return;
      }
      if (tierOf(this.tierOpts(node)) === 'volatile') await reg.dropSafe(id);
      // The copy may have come after an update that froze the file there
      else await reg.touch(id, this.tierOpts(node));
    });
  }

  async *renameTiers(access: Access, opts?: { dryRun?: boolean }): AsyncGenerator<number> {
    if (!isAdmin(access)) throw new NodeAccessDeniedError('/', 'rename storage tiers');
    const ids = await this.store.nodesWithOldTierName?.() ?? [];
    if (opts?.dryRun) {
      yield ids.length;
    } else {
      for (let start = 0; start < ids.length; start += WRITE_BATCH) {
        const batch = ids.slice(start, start + WRITE_BATCH);
        yield await this.withTransaction(batch, (mut) => this.store.renameTiers!(batch, mut.tx));
      }
    }
    for (const mount of this.mountpoints) {
      if (!mount.options?.readonly) yield* mount.vfs.renameTiers(access, opts);
    }
  }

  async *unownedFiles(access: Access): AsyncGenerator<UnownedFile> {
    if (!isAdmin(access)) throw new NodeAccessDeniedError('/', 'list files without a node');
    const reg = this.regs.file;
    if (reg instanceof TieredFileRegistry && !this.store.pathAddressed) {
      let batch: NodeId[] = [];
      for await (const id of await reg.listSafe()) {
        if (!ULID.test(id)) continue;
        batch.push(id as NodeId);
        if (batch.length < UNOWNED_BATCH) continue;
        yield* this.unownedAmong(reg, batch);
        batch = [];
      }
      yield* this.unownedAmong(reg, batch);
    }

    // Two stores may keep their files in one folder: what the one lacks may be another's.
    for (const mount of this.mountpoints) {
      for await (const file of mount.vfs.unownedFiles(access)) {
        if (!(await this.getNodesByIds(access, [file.id])).has(file.id)) yield file;
      }
    }
  }

  private async *unownedAmong(reg: TieredFileRegistry, ids: NodeId[]): AsyncGenerator<UnownedFile> {
    const nodes = await this.getNodesByIds(ADMIN_ACCESS, ids);
    const without = ids.filter((id) => !nodes.has(id));
    if (without.length === 0) return;
    const leaving = new Set((await this.store.pendingStorageDeletes?.() ?? []).map(({ id }) => id));
    for (const id of without) {
      const stat = leaving.has(id) ? undefined : await reg.statSafe(id);
      if (stat && stat.size > 0) yield { id, size: stat.size, mtime: stat.mtime ?? 0 };
    }
  }

  async adoptFile(
    access: Access,
    id: NodeId,
    parentRef: NodeReference,
    name: (file: FileStatX) => string,
    opts?: NodeResolveOptions,
  ): Promise<Node<FileAttrs>> {
    const entry = await this.resolveEntry(access, parentRef, { ...opts, write: true });
    this.assertMountWritable(entry);
    if (entry.vfs !== this) return await entry.vfs.adoptFile(access, id, entry, name, opts);
    if (!isAdmin(access)) throw new NodeAccessDeniedError(entry.vfsAbsPath, 'make a node for a stored file');

    const reg = this.regs.file;
    if (!(reg instanceof TieredFileRegistry) || this.store.pathAddressed) throw new NodeNotSupportedError(NODE_TYPE_FILE);
    if (await this.store.exists(id)) throw new NodeInvalidOperationError(`a node has the file already: ${id}`);
    const file = await reg.statXSafe(id);
    if (!file || file.size === 0) throw new ResourceNotFoundError(id);

    const writtenAt = file.mtime ?? Date.now();
    const fileName = name(file);
    const spec: NodeTreeSpec<FileAttrs> = {
      type: NODE_TYPE_FILE,
      name: fileName,
      props: { uid: (await this.entryNode(entry)).props.uid, birthtime: { uid: access.uid, timestamp: writtenAt } },
      attrs: { name: fileName, mimetype: file.mimetype, size: file.size, sha256: file.sha256, writtenAt: new Date(writtenAt).toISOString() },
    };
    const [node] = await this.createTreeAt<FileAttrs>(access, entry, [spec], id);
    return node;
  }

  async stat(
    access: Access,
    ref: NodeReference,
    opts?: NodeResolveOptions & {
      tx?: Transaction;
    },
  ): Promise<ResourceStat> {
    const entry = await this.resolveEntry(access, ref, opts);

    if (entry.vfs === this) {
      const node = await this.entryNode(entry, opts?.tx);

      assertAccess(access, node, 'r');

      const reg = this.regs[node.type as keyof VfsRegistries];

      if (!reg) {
        throw new NodeNotSupportedError(node.type);
      }

      // A path-addressed store's registry takes the path within the mount
      const id = this.store.pathAddressed ? entry.vfsAbsPath : entry.id;

      return await this.whereKept(node, (routing) => reg.stat(id, routing as any));
    }

    return await entry.vfs.stat(access, entry, opts);
  }

  async statMany(access: Access, ids: NodeId[]): Promise<Map<NodeId, PromiseSettledResult<ResourceStat>>> {
    const result = new Map<NodeId, PromiseSettledResult<ResourceStat>>();
    const pending = new Set(ids);

    if (this.store.getNodes) {
      const own = [...(await this.store.getNodes([...pending])).values()];
      for (const node of own) pending.delete(node.id);
      const readable = own.filter((node) => verifyAccess(access, node.props, 'r'));
      const reachable = await this.reachableIds(access, readable.map((node) => node.id));
      const asked = readable.filter((node) => reachable.has(node.id));
      for (let start = 0; start < asked.length; start += STAT_BATCH) {
        const batch = asked.slice(start, start + STAT_BATCH);
        const settled = await Promise.allSettled(batch.map((node) => this.storageStat(node)));
        for (const [i, node] of batch.entries()) result.set(node.id, settled[i]);
      }
    }

    for (const mount of this.mountpoints) {
      if (pending.size === 0) break;
      const found = await mount.vfs.statMany(access, [...pending]);
      const reachable = found.size === 0 || await this.mountReachable(access, mount);
      for (const [id, stat] of found) {
        pending.delete(id);
        if (reachable) result.set(id, stat);
      }
    }

    return result;
  }

  /** What `node`'s registry says of its storage; `ResourceNotFoundError` only when it is nowhere, on no tier. */
  private async storageStat(node: Node): Promise<ResourceStat> {
    const reg = this.regs[node.type as keyof VfsRegistries];
    if (!reg) throw new NodeNotSupportedError(node.type);
    try {
      const stat = await reg.stat(node.id, this.tierOpts(node) as any);
      if (await this.isOnSafeTier(node, (stat as FileStat).size)) throw new Error('its bytes are on the safe tier');
      return stat;
    } catch (error) {
      if (!await reg.exists(node.id)) throw new ResourceNotFoundError(node.id);
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`storage of ${node.id} is there, and not to be read where the node says: ${reason}`, { cause: error });
    }
  }

  /**
   * Whether a file read from the volatile tier, which has `size` bytes of it there, not what its node
   * says, has its bytes on the safe tier: a version has whose `frozen` mark core up to 0.3.14 lifted.
   */
  private async isOnSafeTier(node: Node, size: number | undefined): Promise<boolean> {
    if (!node.attrs.size || size === node.attrs.size || !this.isVolatile(node)) return false;
    const onDisk = await this.regs.file?.stat(node.id, { ...this.tierOpts(node), tier: 'safe' } as any).catch(() => undefined);
    return onDisk?.size === node.attrs.size;
  }

  /** Whether `node` is a file its attrs, or its tier, have on the volatile tier. */
  private isVolatile(node: Node): boolean {
    return node.type === NODE_TYPE_FILE && tierOf(this.tierOpts(node)) === 'volatile';
  }

  /** What `read` answers of the content of `node`, asked once more where its bytes have been moved to since `node` was read. */
  private async whereKept<T>(node: Node, read: (routing: NodeAttrs) => Promise<T>): Promise<T> {
    const routing = await this.contentOpts(node);
    try {
      return await read(routing);
    } catch (error) {
      if (node.type !== NODE_TYPE_FILE || this.store.pathAddressed) throw error;
      await this.tierMoves.over(node.id);
      const now = await this.contentOpts(await this.store.getNode(node.id).catch(() => node));
      if (tierOf(now) === tierOf(routing)) throw error;
      return await read(now);
    }
  }

  /** `tierOpts` for the content of `node`: of the safe tier where that has its bytes and the volatile one lacks them. */
  private async contentOpts(node: Node): Promise<NodeAttrs> {
    const opts = this.tierOpts(node);
    if (!node.attrs.size || !this.isVolatile(node) || this.store.pathAddressed) return opts;
    // Of two tiers that have them, the one a move keeps them on (see settleTierMove), whatever their sizes:
    // that of a file being written is not what its node says
    const copying = this.tierMoves.copying.get(node.id);
    const move = copying ?? this.tierMoves.unsettled.get(node.id);
    const reg = this.regs.file;
    if (move && reg instanceof TieredFileRegistry) {
      const tier = node.props.tier ?? move.from;
      const other = tier === move.from ? move.to : move.from;
      const isLost = !copying && !await reg.statOn(node.id, tier) && (await reg.statOn(node.id, other))?.size === node.attrs.size;
      return { ...opts, tier: isLost ? other : tier };
    }
    const stat = await this.regs.file?.stat(node.id, opts as any).catch(() => undefined);
    return await this.isOnSafeTier(node, stat?.size) ? { ...opts, tier: 'safe' } : opts;
  }

  async statX(
    access: Access,
    ref: NodeReference,
    opts?: NodeResolveOptions & {
      tx?: Transaction;
    },
  ): Promise<ResourceStat> {
    const entry = await this.resolveEntry(access, ref, opts);

    if (entry.vfs === this) {
      const node = await this.entryNode(entry, opts?.tx);

      assertAccess(access, node, 'r');

      const reg = this.regs[node.type as keyof VfsRegistries];

      if (!reg) {
        throw new NodeNotSupportedError(node.type);
      }

      // A path-addressed store's registry takes the path within the mount
      const id = this.store.pathAddressed ? entry.vfsAbsPath : entry.id;

      return await this.whereKept(node, (routing) => reg.statX(id, routing as any));
    }

    return await entry.vfs.statX(access, entry, opts);
  }

  async subscribe<T extends NodeAttrs = NodeAttrs>(
    getAccess: () => Promise<Access> | Access,
    handler: EventSubscriptionHandler<T>,
    filter?: EventSubscriptionFilter,
    onElsewhere?: () => void | Promise<void>,
  ): Promise<EventSubscription> {
    return this.eventEmitter.subscribe<T>(getAccess, handler, filter, onElsewhere);
  }

  setMounted(mounted: boolean): void {
    this.mounted = mounted;
  }

  async resolveEntry(
    access: Access,
    ref: NodeReference,
    opts?: NodeResolveOptions,
  ): Promise<NodeEntry> {
    if (typeof ref !== 'string') {
      return ref;
    }

    return await this.resolvePath(access, ref, opts);
  }
}
