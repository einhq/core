import { Access } from '../lib/access/types.ts';
import type { GroupId, UserId } from '../lib/mode/mod.ts';
import type { SimilarityMatch, SimilarPair } from '../registries/embedding/types.ts';
import type { GeoBounds, NearbyMatch, PositionFilter, PositionPoint, WithinMatch } from '../registries/position/types.ts';
import type {
  PoolClaimRequest,
  PoolCounts,
  PoolFailOptions,
  PoolJob,
  PoolJobFilter,
  PoolJobId,
  PoolJobInput,
  PoolJobSelector,
  PoolPurgeOptions,
  PoolSweepResult,
} from '../registries/pool/types.ts';
import type { QueueDeadAction, QueueDeadEntry, QueueEntryId, QueuePeekEntry } from '../registries/queue/types.ts';
import type { TrackSummary } from '../registries/track/types.ts';
import type { FileTier } from '../registries/file/tier.ts';
import type { FileStatX } from '../registries/file/types.ts';
import { ResourceHandleIf, ResourceMode, ResourceStat } from '../registries/types.ts';
import { Node, NodeAttrs, NodeChild, NodeId, NodePath, NodeType } from './node.ts';
import type {
  AggregateBucket,
  FindLinksOptions,
  LinkEntry,
  NodeAggregateQuery,
  NodeQuery,
  NodeQueryEntry,
  ParentLink,
  PositionCell,
  PositionGridQuery,
  ResolvedPath,
} from './query.ts';
import {
  ChildCountOptions,
  ChildrenOptions,
  CopyOptions,
  EventSubscription,
  EventSubscriptionFilter,
  EventSubscriptionHandler,
  Mount,
  NodeAttrsUpdate,
  NodeChange,
  NodeChildEntry,
  NodeEntry,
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
} from './types.ts';
import type { Content } from '../registries/content.ts';
import type { IndexDecl } from '../lib/contributions/types.ts';
import type { AuditQuery, AuditRecord } from './audit.ts';
import type { AccessLogPurge, AccessLogQuery, AccessRecord } from '../lib/api/audit.ts';
import type { IdNamed, NamedId, OwnerRelease, ReleasedOwner } from './node-store.ts';
import type { FileAttrs } from './types/file.ts';

/**
 * The virtual filesystem as a module is given it (`cmd.sys.vfs`): every operation takes the
 * caller's `Access` first and a node by id, path or entry, and reaches whatever is mounted below.
 * It reads and writes nodes, one or many at a time, opens their content, queries and searches them,
 * and adds jobs to a pool. It is part of the module contract (`@ein/client`), so a member is added
 * here only when a module needs it; what only core runs belongs to `NodeVFS`.
 */
export interface ModuleVFS {
  // ===== Read Operations =====
  /**
   * Get a node by ID, path, or entry
   * @throws NodeNotFoundError if node doesn't exist
   */
  get<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    ref: NodeReference,
    opts?: NodeResolveOptions,
  ): Promise<Node<T>>;

  /** List the children of a node, each with the name it is linked under. */
  children<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    parentRef: NodeReference,
    opts?: NodeResolveOptions & ChildrenOptions,
  ): Promise<NodeChildEntry<T>[]>;

  /**
   * `children` for many directories at once: the directories in one read and their children in
   * another per store, rather than a round trip or two per directory. Each directory is checked as
   * `children` checks it, and one that cannot be listed fails alone.
   *
   * @returns one listing per ref, in order.
   */
  childrenMany<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    refs: NodeReference[],
    opts?: NodeResolveOptions & ChildCountOptions,
  ): Promise<PromiseSettledResult<NodeChildEntry<T>[]>[]>;

  /**
   * How many children a node has, without listing them: the cheap way to ask
   * "is it empty?" of a directory that is not. It counts those the caller may
   * read, as `children` lists them, unless asked for all.
   */
  childCount(
    access: Access,
    ref: NodeReference,
    opts?: NodeResolveOptions & ChildCountOptions,
  ): Promise<number>;

  /**
   * Check if node exists
   */
  exists(
    access: Access,
    ref: NodeReference,
    opts?: NodeResolveOptions,
  ): Promise<boolean>;

  resolvePath(
    access: Access,
    path: NodePath,
    opts?: NodeResolveOptions,
  ): Promise<NodeEntry>;

  /**
   * Resolve a node reference to an entry: an entry is returned as it is, a
   * path is resolved through whatever is mounted along it
   */
  resolveEntry(
    access: Access,
    ref: NodeReference,
    opts?: NodeResolveOptions,
  ): Promise<NodeEntry>;

  resolveId(
    access: Access,
    id: NodeId,
  ): Promise<NodeEntry[]>;

  /**
   * Absolute paths for many ids at once — the batched form of `resolveId`.
   *
   * Prefer this whenever resolving more than a couple of ids: `resolveId`
   * reads every ancestor node in full, per id. Ids that resolve nowhere are
   * absent from the map; hard-linked nodes map to several paths.
   */
  resolveIdPaths(
    access: Access,
    ids: NodeId[],
  ): Promise<Map<NodeId, string[]>>;

  /** As `resolveIdPaths`, but each path also carries its direct parent id. */
  resolveIdEntries(
    access: Access,
    ids: NodeId[],
  ): Promise<Map<NodeId, ResolvedPath[]>>;

  /**
   * Which parent each id hangs under, and the name it is linked as — without
   * building a single path.
   *
   * For callers that hold a batch of ids from a registry and need to know what
   * kind of thing each one is before deciding which ones are worth resolving in
   * full. A link is kept only when its parent is a directory the caller can
   * reach and pass through; the node itself is not read, so a caller that shows
   * the result to a user must read the nodes it ends up naming.
   */
  getParentLinksByIds(
    access: Access,
    ids: NodeId[],
  ): Promise<Map<NodeId, ParentLink[]>>;

  /**
   * The child edges under each of many nodes — name and id — in one batched
   * lookup per store, without building a path or reading a node.
   *
   * For walking down a known layout from thousands of nodes at once (a file's
   * `metadata/content/text_bgem3`). Only ids the caller can reach and read
   * are listed; the children themselves are not read, so a caller that shows
   * what it reaches must read or resolve those nodes. An id held here maps to
   * its children, `[]` for a leaf; an id nobody holds is absent.
   */
  getChildLinksByIds(
    access: Access,
    ids: NodeId[],
  ): Promise<Map<NodeId, NodeChild[]>>;

  /**
   * Fetch many nodes by id at once, access-filtered.
   *
   * Prefer over a `get` loop when filtering a batch of candidates. Rows carry
   * no link count (`count` 0) — `get` the few that actually need it.
   */
  getNodesByIds<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    ids: NodeId[],
  ): Promise<Map<NodeId, Node<T>>>;

  // ===== Write Operations =====
  /**
   * Ensure a node exists, if exists props and attrs are ignored
   * @returns Node if created or exists
   */
  ensure<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    type: NodeType,
    parentRef: NodeReference,
    name: string,
    opts?: NodeResolveOptions & {
      props?: Partial<NodePropsCreate>;
      attrs?: T;
    },
  ): Promise<Node<T>>;

  /**
   * Create a node
   * @returns Node if created
   */
  create<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    type: NodeType,
    parentRef: NodeReference,
    name: string,
    opts?: NodeResolveOptions & {
      props?: Partial<NodePropsCreate>;
      attrs?: T;
    },
  ): Promise<Node<T>>;

  /**
   * Create a whole subtree under one existing parent, as one transaction and
   * one batch of post-commit events. Use it whenever the nodes are written
   * together and a reader has no use for a half-built tree.
   *
   * @returns the created top-level nodes, in spec order.
   */
  createTree<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    parentRef: NodeReference,
    specs: NodeTreeSpec<T>[],
    opts?: NodeResolveOptions,
  ): Promise<Node<T>[]>;

  /**
   * Update a node
   * @returns Node if updated
   */
  update<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    ref: NodeReference,
    opts?: NodeResolveOptions & {
      props?: NodePropsUpdate;
      attrs?: NodeAttrsUpdate<T>;
    },
  ): Promise<Node<T>>;

  /**
   * `update` for many nodes, each given the same change, in batches: a batch takes its whole lock
   * set, is one transaction, and commits and lets go before the next begins. The nodes are not
   * changed atomically: one transaction for them all would hold every lock until the last node was
   * written, with every other writer to any of them queued behind it. A reader can see some
   * changed and others not, and an aborted call leaves the rest as they were.
   *
   * A node that refuses (no write access, gone, on a read-only mount) fails alone, and the others
   * go on. A node reached by several entries is written once.
   *
   * @returns one result per ref, in order.
   */
  updateMany<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    refs: NodeReference[],
    opts?: UpdateManyOptions<T>,
  ): Promise<PromiseSettledResult<Node<T>>[]>;

  /**
   * `update` for many nodes, each given its own change, in batches as `updateMany` makes them: a
   * batch takes its whole lock set, is one transaction, and commits before the next begins. A node
   * that refuses, or whose change's `guard` does, fails alone. Two changes to one node are made one
   * after the other, in order.
   *
   * @returns one result per change, in order.
   */
  updateEach<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    changes: NodeChange<T>[],
    opts?: { signal?: AbortSignal },
  ): Promise<PromiseSettledResult<Node<T>>[]>;

  /**
   * Rename/move a node. Within one backend the node itself moves; between two mounted backends
   * its tree is copied and the source removed, so the node at the destination is a new one.
   * A node already at the destination name is replaced, as Unix `rename` does, unless it has
   * children (`NodeInvalidOperationError`) or `failIfExists` is set (`NodeAlreadyExistsError`).
   * @returns Node if renamed/moved
   */
  rename<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    oldParentRef: NodeReference,
    oldName: string,
    newParentRef: NodeReference,
    newName: string,
    opts?: NodeResolveOptions & { failIfExists?: boolean },
  ): Promise<Node<T>>;

  /**
   * Move many nodes, as `rename` moves one, in the order given: in chunks of a fixed size, each of
   * which takes its whole lock set and is one transaction. In the same transaction every softlink
   * the store holds whose target is a moved path, or lies under one, is re-pointed at the new
   * path, and a relation link's `relation.peerLink` with it, as is the `peerLink` that names a moved
   * relation link. Each such link follows whoever owns it, and is counted in `relinked` when the
   * caller may read it. Links another store holds, and those to a node moved between stores, are re-pointed once the moves
   * are made, as far as the caller can see them. `renameLinks` renames the links named after a
   * moved node with it.
   *
   * A move that refuses — no access, a source that is gone, a taken name with `failIfExists`, a
   * move into its own subtree, a destination another move in the chunk names or empties, a move
   * whose `guard` throws — fails alone, before anything is written. A failure while writing fails its whole chunk, with nothing
   * in it written. A source that is gone with its destination there is a move an earlier call made
   * (`already`), so a call cut short can be made again.
   *
   * @returns one result per move, in order.
   */
  renameMany<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    moves: RenameMove[],
    opts?: RenameManyOptions,
  ): Promise<PromiseSettledResult<RenamedNode<T>>[]>;

  /**
   * Link an existing node as child of another parent (hard link)
   * Increments the node's link count (props.count)
   * @returns Node if linked
   */
  link<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    ref: NodeReference,
    parentRef: NodeReference,
    name: string,
    opts?: NodeResolveOptions,
  ): Promise<Node<T>>;

  /**
   * Unlink a node from a parent
   * Decrements link count (props.count), deletes node if count reaches 0
   * @returns true if unlinked (and possibly deleted)
   */
  unlink(
    access: Access,
    ref: NodeReference,
    parentRef: NodeReference,
    opts?: NodeResolveOptions & {
      recursive?: boolean;
    },
  ): Promise<boolean>;

  /**
   * `unlink` for many nodes, each by the edge its path names — the node there itself, a softlink
   * never followed — in chunks of a fixed size, each of which takes its whole lock set and is one
   * transaction. A node losing its last link is deleted. One that would lose it while it still has
   * children, a parent the caller may not write, and a path with nothing at it fail alone, before
   * anything in the chunk is written. With `recursive`, as `unlink` with it, a node losing its last
   * link is emptied of its descendants first; a chunk's subtrees are emptied together.
   *
   * @returns one result per path, in order: true when the node itself went with its last link.
   */
  unlinkMany(
    access: Access,
    targets: UnlinkTarget[],
    opts?: { signal?: AbortSignal; recursive?: boolean },
  ): Promise<PromiseSettledResult<boolean>[]>;

  /**
   * Copy a node to a new location, across VFS backends too. The source tree is read and checked
   * before anything is written, and a copy that fails part-way is removed again.
   * @param access Access context
   * @param sourceRef Source node reference
   * @param destParentRef Destination parent reference
   * @param newName Optional new name (defaults to source name)
   * @param opts Options including recursive, overwrite, maxDepth
   * @returns The newly created node copy
   * @throws NodeInvalidOperationError for a node with children without `recursive`
   * @throws NodeAlreadyExistsError if dest exists and overwrite=false
   */
  copy<T extends NodeAttrs = NodeAttrs>(
    access: Access,
    sourceRef: NodeReference,
    destParentRef: NodeReference,
    newName?: string,
    opts?: NodeResolveOptions & CopyOptions,
  ): Promise<Node<T>>;

  // ===== Streaming Operations =====

  /**
   * Have a file count as being written until `release`, for a program that writes its bytes on this
   * host's disk itself: meanwhile no move to another storage tier takes them from `path`. It asks for
   * what an `open` to write does, and records nothing: what the file holds then is its caller's to record.
   *
   * @returns where its bytes are on the disk, undefined for a file with none there, which only an `open`
   * writes, and what ends it; calling that again does nothing
   */
  holdForWriting(access: Access, ref: NodeReference, opts?: NodeResolveOptions): Promise<{ path?: string; release(): Promise<void> }>;

  /**
   * Open a node's content through its type's registry
   *
   * @param access - Access context (uid, gid, etc.)
   * @param ref - Node reference (ID, path, or entry)
   * @param opts - Open options (mode, truncate, etc.); `port`, for a connection to a socket node
   *   whose client is in another thread, is what its messages come and go over
   * @returns the registry's handle
   */
  open(
    access: Access,
    ref: NodeReference,
    opts?: NodeResolveOptions & {
      mode?: ResourceMode;
      port?: MessagePort;
    },
  ): Promise<ResourceHandleIf>;

  /**
   * Change a small text file by what it says: `change` is given its text and answers what to put in
   * its place, or undefined to leave it as it is. Rewrites of one file are made one at a time, each
   * on what the one before it left, and the new text is put in place in one step: a reader finds
   * the text before or after, never an empty file, and a stop part-way leaves one or the other. An
   * `open` that writes does not wait for a rewrite. The file must be there (`ensure` it first), and
   * `change` must not rewrite the same file, which would wait for itself. An error it throws
   * changes nothing. A file of the volatile tier whose bytes are gone reads as empty text.
   *
   * @returns whether the text changed; one answered as it was is not written
   */
  rewrite(
    access: Access,
    ref: NodeReference,
    change: (text: string) => string | undefined | Promise<string | undefined>,
    opts?: NodeResolveOptions,
  ): Promise<boolean>;

  stat(
    access: Access,
    ref: NodeReference,
    opts?: NodeResolveOptions,
  ): Promise<ResourceStat>;

  /**
   * `stat` for many nodes by id, in one read of the nodes: a result per node the caller can read,
   * and none for an id of any other. A node whose storage is gone is rejected with
   * `ResourceNotFoundError`; one whose storage could not be asked, or is not where the node says,
   * with what went wrong.
   */
  statMany(access: Access, ids: NodeId[]): Promise<Map<NodeId, PromiseSettledResult<ResourceStat>>>;

  statX(
    access: Access,
    ref: NodeReference,
    opts?: NodeResolveOptions,
  ): Promise<ResourceStat>;

  // ===== Work Pools =====
  /**
   * Operations on a `pool` node. Unlike the similarity and geo searches below,
   * these are path-scoped rather than a fan-out across mounts: each one resolves
   * its node, checks access on it, and routes to the owning VFS, exactly as
   * `open` does.
   *
   * Add a job, or upsert it when its `dedupKey` matches a live one. Requires
   * write access to the pool node.
   */
  poolAdd(access: Access, ref: NodeReference, job: PoolJobInput): Promise<PoolJob>;

  // ===== Similarity Search =====
  /**
   * Find embeddings similar to the given vector across this VFS and all
   * mounted sub-VFS instances recursively, returning the global top matches
   * sorted by similarity (descending).
   *
   * `within` ranks only those embedding ids, exactly — for "which of these
   * pictures", which the nearest-neighbour search over the whole type cannot
   * answer once the set is larger than the few hundred rows it returns.
   */
  findSimilar(
    access: Access,
    embeddingType: string,
    data: Uint8Array,
    limit?: number,
    threshold?: number,
    within?: NodeId[],
  ): Promise<SimilarityMatch[]>;

  /**
   * All near-neighbour edges among the embeddings of one type across this VFS
   * and all mounted sub-VFS instances recursively — each mount's edges
   * concatenated (edges never cross a mount boundary). The clustering primitive
   * behind duplicate detection and face grouping.
   */
  findAllPairs(
    access: Access,
    embeddingType: string,
    limit?: number,
    threshold?: number,
  ): Promise<SimilarPair[]>;

  /**
   * The raw vectors behind a set of embedding node ids, gathered across this VFS
   * and all mounted sub-VFS instances. For callers that need every pairwise
   * comparison inside a subset the index cannot express — the alternative is one
   * `open`/`read` round trip per id. Ids with no stored vector are absent.
   */
  getVectors(
    access: Access,
    embeddingType: string,
    ids: NodeId[],
  ): Promise<Map<NodeId, Uint8Array>>;

  // ===== Geo Search =====
  // A `filter` limits a search to the positions of some types of node: `{ ownerTypes: ['location'] }`
  // finds locations and leaves out the photos beside them, before `limit` is applied.

  /**
   * Find positions within a radius of a point across this VFS and all
   * mounted sub-VFS instances recursively, sorted by distance.
   */
  findNearby(
    access: Access,
    lat: number,
    lng: number,
    radiusMeters?: number,
    limit?: number,
    filter?: PositionFilter,
  ): Promise<NearbyMatch[]>;

  /**
   * Find position points inside a bounding box across this VFS and all
   * mounted sub-VFS instances recursively.
   */
  findWithin(
    access: Access,
    bounds: GeoBounds,
    limit?: number,
    filter?: PositionFilter,
  ): Promise<WithinMatch[]>;

  /**
   * How many positions each cell of a grid over a bounding box holds, across this VFS and all
   * mounted sub-VFS instances: what a map draws instead of its points once there are thousands of
   * them. Each store counts its own in one read, and only positions the caller can reach and read.
   * The fullest cells come first.
   */
  gridWithin(access: Access, query: PositionGridQuery): Promise<PositionCell[]>;

  /**
   * Find positions whose shape (polygon, or radius fallback) contains a
   * point, across this VFS and all mounted sub-VFS instances recursively,
   * sorted by distance to the shape's center.
   */
  findContaining(
    access: Access,
    lat: number,
    lng: number,
    limit?: number,
    filter?: PositionFilter,
  ): Promise<NearbyMatch[]>;

  /**
   * The point of each of many position nodes, by id, gathered across this VFS and all mounted
   * sub-VFS instances: for a caller that holds a batch of `position` ids (a page of files'
   * children) and needs their coordinates, where a search would read the whole map. A polygon's
   * point is its centroid. Ids the caller cannot reach and read, and ids with no stored point, are
   * absent.
   */
  getPoints(
    access: Access,
    ids: NodeId[],
  ): Promise<Map<NodeId, PositionPoint>>;

  /**
   * The summary of each of many track nodes, by id — point count, time span and extent — in one
   * registry read per VFS, gathered across this VFS and all mounted sub-VFS instances: for a
   * listing of tracks, which must not open each one. Ids the caller cannot reach and read, and ids
   * that are not tracks, are absent.
   */
  trackSummaries(
    access: Access,
    ids: NodeId[],
  ): Promise<Map<NodeId, TrackSummary>>;

  // ===== Attribute Queries =====
  /**
   * Find nodes by their attrs across this VFS and all mounted sub-VFS
   * instances, without walking the tree. Results are access-filtered and
   * resolved to absolute paths. Fewer than `limit` entries means there are no
   * more: a page is never cut short by rows the caller may not see. A softlink is
   * found only in a folder the caller may list, as its name and target are the
   * folder's to tell.
   *
   * `within` limits it to a subtree, answered by the store holding the root;
   * `notWithin` leaves subtrees out (see `NodeQuery`).
   */
  query(access: Access, query: NodeQuery): Promise<NodeQueryEntry[]>;

  /**
   * How many nodes are within `path` (see `NodeQuery.within`), counted up to
   * `cap`: `cap` means at least that many. What a caller asks before reading a
   * whole subtree at once. Needs read and execute on `path`.
   */
  countWithin(access: Access, path: NodePath, cap: number): Promise<number>;

  /**
   * Find the softlinks pointing at `targets` — the reverse of following one.
   *
   * Links are one-directional, so this is how a subject answers "what refers
   * to me?" without walking the tree. Results are
   * access-filtered and resolved to absolute paths, and each carries the id of
   * the directory the link sits in — usually the node the caller actually
   * wants. A relative link (`../photo.jpg`) is found by the path it resolves
   * to from its directory.
   *
   * Links in a folder the caller may pass through but not list are found too,
   * for a caller that has to know every link it can reach before it writes. One
   * that shows somebody what it finds, or answers from it, asks for `listed`.
   * Links in a trash are left out unless asked for with `trashed`.
   */
  findLinks(
    access: Access,
    targets: NodePath | NodePath[],
    limit?: number,
    opts?: FindLinksOptions,
  ): Promise<LinkEntry[]>;

  /**
   * `findLinks` for the links pointing at one of `paths` or anywhere under one
   * (`/a/b` covers `/a/b/c`, not `/a/bc`): what a move of `paths` re-points.
   */
  findLinksUnder(
    access: Access,
    paths: NodePath[],
    limit?: number,
    opts?: FindLinksOptions,
  ): Promise<LinkEntry[]>;

  /**
   * Bucket-count nodes by one or more attr or node-column dimensions across
   * this VFS and all mounted sub-VFS instances. A per-year histogram for a
   * date range control; a pipeline×status matrix for the dashboard.
   *
   * Only nodes the caller may read and reach are counted, as `query` returns
   * them; a node below a file is counted only when it hangs directly under one
   * (a face under a photo). `within` needs read and execute on its root, as
   * listing it does.
   */
  aggregate(access: Access, query: NodeAggregateQuery): Promise<AggregateBucket[]>;

  /**
   * Read the audit trail, newest first, or with `query.after` oldest first from there: who
   * created, changed, moved, linked or removed which node, and when. Administrators only. Covers
   * this VFS's own store and what is mounted into it, merged in id order.
   */
  audit(access: Access, query: AuditQuery): Promise<AuditRecord[]>;

  /**
   * Get all mount points
   */
  mounts(access: Access): Mount[];

  // ===== Event Notifications (Optional) =====
  /**
   * Subscribe to node changes.
   *
   * Handlers run after the mutation that produced the event has committed and
   * released its locks, so one may read or write the VFS freely. They are still
   * awaited, so the mutation does not return until they are done.
   *
   * @param onElsewhere With `followLinks`, called when `pathPrefix` has come to lead elsewhere: a
   *   softlink on the way was pointed at another node, or a node on it came, went or was moved, or
   *   was given or lost a further hard link there.
   *   What the subscriber read there before no longer holds.
   */
  subscribe?<T extends NodeAttrs = NodeAttrs>(
    getAccess: () => Promise<Access> | Access,
    handler: EventSubscriptionHandler<T>,
    filter?: EventSubscriptionFilter,
    onElsewhere?: () => void | Promise<void>,
  ): Promise<EventSubscription>;
}

export type MoveToTierOptions = {
  /** Only say what a move would do. */
  dryRun?: boolean;
  /** The file it is to be: another one that has taken its path is an error. */
  id?: NodeId;
  /**
   * Move also a file whose bytes have other names on the disk, which keep the bytes they have, and one
   * whose stored file is a link to bytes kept elsewhere, which stay there.
   */
  shared?: boolean;
  /** Stops a copy under way, with the file as it was. */
  signal?: AbortSignal;
};

/** Where a file's bytes were, how many they are, and whether they were `moved`, only had their tier `recorded` as both are one place, or were `there` already. */
export type MovedToTier = { from: FileTier; size: number; outcome: 'moved' | 'recorded' | 'there' };

/**
 * The virtual filesystem as core sees it: `ModuleVFS`, and the store's identity and lifecycle,
 * mounting, the worker's side of a pool, a queue's dead letters and the store's administration.
 */
export interface NodeVFS extends ModuleVFS {
  /**
   * Put `content` in place of a file's in one step, once all of it has come: a reader finds the
   * content before or after, never an empty file or a part, and a stream that breaks off or a stop
   * part-way leaves what was there. It asks for write access alone and takes turns with `rewrite`,
   * not with an `open` that writes. The file must be there. A file with other hard links on disk has
   * it copied in, which a stop may cut short until EiN starts again and a reader who has the file open
   * from before sees. On an SFTP server without OpenSSH's `posix-rename` it is written in place as the
   * content comes, so give it one that is held whole.
   */
  replace(
    access: Access,
    ref: NodeReference,
    content: Content,
    opts?: NodeResolveOptions,
  ): Promise<void>;

  /**
   * Put the bytes of a file on the safe tier and record that tier on its node, for one whose bytes
   * nothing makes again although its attrs route it to the volatile tier, or did when they were
   * written. They are taken from where they are, of the length and with the hash the node has; the
   * file's attrs stay as they are. Without such bytes, with others that the node does not explain, or
   * when the file changes meanwhile, it is an error and the node is as it was. A file recorded on
   * the safe tier already is put right where a stop cut its move short. A `NodeBytesHeldError` when it is
   * being written. An administrator's, who may do it to a frozen file too.
   *
   * @param opts.dryRun Only look where the bytes are
   * @param opts.id The file it is to be: another one that has taken its path is an error
   * @returns the tier the bytes were on
   */
  moveToSafe(
    access: Access,
    ref: NodeReference,
    opts?: NodeResolveOptions & { dryRun?: boolean; id?: NodeId },
  ): Promise<'safe' | 'volatile'>;

  /**
   * Store the tier of every node that has it under a name it had in an older release under the name it
   * has now, in trashes too. Nothing that is read changes, so nothing is announced and no node counts as
   * changed. A mount that is read-only is left as it is. An administrator's.
   *
   * @param opts.dryRun Only count them
   * @returns how many, a batch at a time: a caller that stops asking stops it between two
   */
  renameTiers(access: Access, opts?: { dryRun?: boolean }): AsyncIterable<number>;

  /**
   * Move the bytes of a file to the storage tier `to`, and have its node name it: the file keeps its id,
   * links and history, its content and when that was written. A stop at any point leaves it readable, and
   * the next start removes what is left over. Who has it open to read goes on reading. An error with the
   * file as it was when its bytes are gone or are not what the node says, and a `NodeBytesHeldError` when it
   * is being written, or its bytes are shared. An administrator's, who may do it to a frozen file too.
   */
  moveToTier(access: Access, ref: NodeReference, to: FileTier, opts?: NodeResolveOptions & MoveToTierOptions): Promise<MovedToTier>;

  /**
   * Have the node of a file whose bytes are not on the tier it names, as after a database was restored from
   * before they were moved, name the other of the safe and the volatile tier, where they are. They have the
   * length the node has, and its hash when it has one, and stay where they are. A file with nothing on its own tier and other bytes there is an
   * error, and a `NodeBytesHeldError` one that is being written. An administrator's.
   *
   * @param opts.dryRun Only look where the bytes are, and compare them
   * @param opts.id The file it is to be: another one that has taken its path is an error
   * @returns the tier the bytes are on; undefined when that is the one the node names, or neither
   */
  recordTier(
    access: Access,
    ref: NodeReference,
    opts?: NodeResolveOptions & { dryRun?: boolean; id?: NodeId },
  ): Promise<'safe' | 'volatile' | undefined>;

  /**
   * The files on the safe tier that no node has, in no order: those that came after the dump a database
   * was restored from. One whose node was deleted, and whose bytes are yet to go, is not among them. An
   * administrator's.
   */
  unownedFiles(access: Access): AsyncIterable<UnownedFile>;

  /**
   * Make a node for one of `unownedFiles` under `parentRef`, with its id, so that the bytes stay
   * where they are: a stop leaves the file without a node, or whole. Owned by who owns the parent. The
   * name is what `name` answers to what the bytes are. An error for an id that has a node, or no bytes.
   */
  adoptFile(
    access: Access,
    id: NodeId,
    parentRef: NodeReference,
    name: (file: FileStatX) => string,
    opts?: NodeResolveOptions,
  ): Promise<Node<FileAttrs>>;

  /** The store's name, for debugging and logging */
  readonly name: string;

  /** The store's type */
  readonly type: 'persistent' | 'dynamic' | 'readonly';

  /** Where the content comes from, when it is somewhere else (`user@host:path`) */
  readonly source?: string;

  readonly rootId: NodeId;

  initialize(): Promise<void>;

  dispose(): Promise<void>;

  isHealthy(): Promise<boolean>;

  // ===== Bulk writes =====

  /**
   * Write files and directories into the directory `ref` from entries that may arrive as they are
   * read, an archive unpacking. A file must not exist yet; a directory may, and is given the
   * entry's mode. What was written before a failure stays. `written` is told the number of files
   * in place after each.
   *
   * On a store whose hierarchy is a host directory, and for an access no check refuses, each entry
   * is one host call and only the nodes made directly in `ref` are announced and audited, as
   * created; otherwise node by node, each checked and announced.
   *
   * @returns the number of files written
   */
  writeTree(
    access: Access,
    ref: NodeReference,
    entries: AsyncIterable<TreeEntry>,
    opts?: NodeResolveOptions & { written?: (files: number) => void | Promise<void> },
  ): Promise<number>;

  // ===== Work Pools: the worker's side =====
  /**
   * Claim the best job the offer can run, under a lease. Blocking when `signal`
   * is given, in which case it resolves null only on a genuine abort.
   */
  poolClaim(access: Access, ref: NodeReference, req: PoolClaimRequest, signal?: AbortSignal): Promise<PoolJob | null>;

  /** Extend a lease. False when the job is no longer claimed by `owner`. */
  poolHeartbeat(access: Access, ref: NodeReference, jobId: PoolJobId, owner: string, leaseMs?: number): Promise<boolean>;

  poolComplete(access: Access, ref: NodeReference, jobId: PoolJobId, owner: string, result?: unknown): Promise<PoolJob | null>;

  /** Retry with backoff until the attempts run out, then fail terminally. */
  poolFail(access: Access, ref: NodeReference, jobId: PoolJobId, owner: string, error: string, opts?: PoolFailOptions): Promise<PoolJob | null>;

  /** Hand a claimed job back unrun, giving back the attempt its claim counted. */
  poolRelease(access: Access, ref: NodeReference, jobId: PoolJobId, owner: string, delayMs?: number): Promise<PoolJob | null>;

  poolCancel(access: Access, ref: NodeReference, sel: PoolJobSelector): Promise<number>;

  /** Return terminal jobs to `ready` with a clean attempt count. */
  poolRetry(access: Access, ref: NodeReference, sel: PoolJobSelector): Promise<number>;

  /** Delete terminal jobs, so a pool does not grow without bound. */
  poolPurge(access: Access, ref: NodeReference, opts?: PoolPurgeOptions): Promise<number>;

  poolJobs(access: Access, ref: NodeReference, filter?: PoolJobFilter): Promise<PoolJob[]>;

  /** One job of the pool, whatever its state; null once purged or when it is another pool's. */
  poolJob(access: Access, ref: NodeReference, jobId: PoolJobId): Promise<PoolJob | null>;

  poolCounts(access: Access, ref: NodeReference): Promise<PoolCounts>;

  /** Reclaim expired leases, fail exhausted jobs, promote aging. Idempotent. */
  poolSweep(access: Access, ref: NodeReference): Promise<PoolSweepResult>;

  // ===== Queue Operations =====

  /** The first `limit` live entries of a queue in delivery order, claiming none; reading a queue would consume them. */
  queuePeek(access: Access, ref: NodeReference, limit: number): Promise<QueuePeekEntry[]>;

  /** The first `limit` entries a queue set aside after they ran out of delivery attempts. */
  queueDead(access: Access, ref: NodeReference, limit: number): Promise<QueueDeadEntry[]>;

  /** Retry or drop a queue's dead-lettered entries, all or those of `ids`; returns how many. Needs write access. */
  queueSettleDead(access: Access, ref: NodeReference, action: QueueDeadAction, ids?: QueueEntryId[]): Promise<number>;

  /**
   * Create the attr indexes a module declared (`mod.json` `indexes`) in this VFS's store, if they
   * are missing. Administrators only: it is DDL, and on a large table it takes a while.
   */
  ensureAttrIndexes(access: Access, indexes: IndexDecl[]): Promise<void>;

  /**
   * Take a deleted user's uid or group's gid off every node in this VFS and every mount: what it
   * owned goes to `release.to`, and every ACL entry naming it is dropped. Administrators only.
   */
  releaseOwner(access: Access, release: OwnerRelease): Promise<ReleasedOwner>;

  /**
   * How many nodes in this VFS and every mount name a uid or gid, but those of `except` (see
   * `NodeStore.countNamed`). Administrators only.
   */
  countNamed(access: Access, named: NamedId, except: NodeId[]): Promise<IdNamed>;

  /**
   * The uids and gids named by the stored reach of some node, in this VFS and every mount (see
   * `NodeStore.reachNamed`): after an id's release it should be among them no more. Administrators
   * only.
   */
  reachNamed(access: Access): Promise<{ uids: UserId[]; gids: GroupId[] }>;

  /**
   * Add records to the access log: in this VFS's own store when it keeps one, otherwise in the
   * first mount that does. Says whether any did. Internal: no command writes the log.
   */
  appendAccessLog(records: AccessRecord[]): Promise<boolean>;

  /**
   * Read the access log, newest first, or with `query.after` oldest first from there: who signed
   * in or out, opened a share link or downloaded what, from where, and when. Administrators only.
   * Covers this VFS's own store and what is mounted into it, merged in id order.
   */
  accessLog(access: Access, query: AccessLogQuery): Promise<AccessRecord[]>;

  /**
   * Delete the access-log records `purge` names, in this VFS's own store and what is mounted into
   * it, and say how many went. Administrators only.
   */
  accessLogPurge(access: Access, purge: AccessLogPurge): Promise<number>;

  // ===== Mount Operations =====
  /**
   * Mount a backend at a specific path
   */
  mount(
    access: Access,
    path: NodePath,
    vfs: NodeVFS,
    opts?: Mount['options'] & NodeResolveOptions,
  ): Promise<void>;

  /**
   * Unmount a backend from a path
   */
  unmount(
    access: Access,
    path: NodePath,
    opts?: NodeResolveOptions,
  ): Promise<void>;

  /**
   * Told by the VFS it is mounted into (true) or detached from (false).
   *
   * A mounted VFS sees its own paths relative to its mount point, so it leaves
   * publishing to the queues to the outermost VFS, which knows the absolute
   * path.
   */
  setMounted?(mounted: boolean): void;
}
