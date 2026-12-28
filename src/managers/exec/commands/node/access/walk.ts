import { basename, dirname, join, resolve } from '@std/path';
import { isAdmin, isPinned, USERS_GID, verifyAccess } from '../../../../../lib/access/mod.ts';
import type { Access } from '../../../../../lib/access/mod.ts';
import { isKeptComment, keepsWords, keptAccess, unkeptAccess, withoutLinks } from '../../../../../lib/comments/kept.ts';
import { COMMENTS_DIR, isComment, withCommentedOwner } from '../../../../../lib/comments/mod.ts';
import { matchLinkAccess } from '../../../../../lib/access/hidden-links.ts';
import { isHiddenMode, MODE_HIDDEN, type ModeACL } from '../../../../../lib/mode/mod.ts';
import { isPathWithin } from '../../../../../vfs/audit.ts';
import { assertAccess, MODE_OWNER_BITS } from '../../../../../vfs/mod.ts';
import { NODE_TYPE_DIRECTORY } from '../../../../../vfs/types/directory.ts';
import { NODE_TYPE_FILE } from '../../../../../vfs/types/file.ts';
import type { Node, NodeAttrsUpdate, NodeChildEntry, NodeEntry, NodeId, NodePath, NodePropsUpdate, NodeResolveOptions, NodeVFS } from '../../../../../vfs/mod.ts';

/** What one node in the subtree could not be given. */
type SubtreeFailure = {
  path: NodePath;
  message: string;
};

export type SubtreeResult = {
  /** Nodes written, the root included. */
  updated: number;
  /** Nodes left alone because they hold their own access, subtree and all. */
  pinned: number;
  /** Nodes not descended into because something else is mounted there. */
  skipped: number;
  failed: number;
  failures: SubtreeFailure[];
  /** Files a change that shows them again showed; what a file itself holds is not counted. */
  unhidden: number;
};

/** What the walk writes. */
type SubtreeChange = {
  /** Given to the root and to every node below it the walk keeps. */
  props?: NodePropsUpdate;
  /**
   * Each written node's access list, worked out from the list it has: an entry added to or
   * dropped from every node leaves the rest of each node's own list as it was.
   */
  acl?: (current: readonly ModeACL[]) => ModeACL[];
  /** Each written node's mode, worked out from the mode it has: `chmod -r o-rw` keeps each node's other bits. */
  mode?: (current: number) => number;
  /** Hide each written node (`MODE_HIDDEN`), or show it again; left out, each keeps its own hidden bit. */
  hidden?: boolean;
  /** Given to the root alone: a pin is a statement about the node it is set on. */
  rootAttrs?: NodeAttrsUpdate;
};

type SubtreeOptions = {
  /** Descend below the root. Off, only the root is written. */
  recursive?: boolean;
  /**
   * Ctrl-C: stops the walk between batches rather than the process. Nothing is written after it
   * aborts, the root included, and the nodes not reached are not counted as failed.
   */
  signal?: AbortSignal;
  /** Failures kept for reporting; the counts stay exact past this. */
  maxFailures?: number;
  /**
   * How the **named** node is resolved — the command's own `-L`. Descendants are not resolved at
   * all: each is written as the node its directory lists, so a softlink is written as itself.
   */
  rootResolve?: NodeResolveOptions;
  /**
   * The authority the writes are made with, when it is more than `access` has
   * (`access-set --default-owner`). Every node written is still one `access` may write.
   */
  writer?: Access;
};

const DEFAULT_MAX_FAILURES = 20;

/** A directory holding fewer roots than this is not listed for them: each is resolved by its path. */
const LIST_MIN_ROOTS = 4;

/**
 * A directory is listed for its roots only when it holds at most this many children per root: a
 * path walk and a read per root cost about what a few dozen listed children do.
 */
const LIST_RATIO = 16;

/** The mode of a softlink that holds nothing back: what it sits in says who comes as far as it. */
const OPEN_LINK_MODE = 0o777;

/** The access, before it is written, of a node that keeps what is said of it from visitors. */
type Kept = Pick<Node['props'], 'mode' | 'acl'>;

/** What a node is known to have before it is written. */
type OwnAccess = { acl?: readonly ModeACL[]; mode?: number; uid?: number; isLink?: boolean; isOthersLink?: boolean; commentedOwner?: number; keptOn?: Kept };

/**
 * What one node is written with: the change's props, and its own list and mode edited when the change
 * edits them. The node keeps its own hidden bit whatever mode the change gives, unless the change
 * hides or shows it (`hidden`), which a softlink below the root (`isLink`) never is by the walk: it has
 * the access its target calls for (`matchLinkAccess`). A link of someone else's than the folder or file
 * it is in (`isOthersLink`) is open whatever mode the change gives. A comment keeps the entry of the owner
 * of what it is on (`commentedOwner`) whatever list the change gives. One on a node that keeps what is said
 * of it from visitors (`keptOn`) stays closed to them: the change is made to the access it would have been
 * open with, and what comes out is closed (`keptAccess`). With `keepOwnerBits` the node keeps its owner's
 * bits, sticky bit and hidden bit whatever the change gives, as those are its owner's to change.
 */
const propsFor = (change: SubtreeChange, own: OwnAccess, keepOwnerBits: boolean): NodePropsUpdate | undefined => {
  if (own.keptOn === undefined || own.mode === undefined) return changedProps(change, own, keepOwnerBits);
  if (own.isLink) {
    const props = changedProps(change, own, keepOwnerBits);
    return props?.acl ? { ...props, acl: withoutLinks(props.acl) } : props;
  }
  const open = unkeptAccess({ mode: own.mode, acl: own.acl }, own.keptOn);
  // An edit that takes away the entry of `users` leaves them what everyone else has on what the comment is on.
  const hasUsers = (acl?: readonly ModeACL[] | null) => acl?.some((entry) => entry.gid === USERS_GID) ?? false;
  if (change.acl && hasUsers(own.acl) && !hasUsers(change.acl(own.acl ?? []))) open.mode &= own.mode | own.keptOn.mode | ~0o007;
  const props = changedProps(change, { ...own, ...open }, keepOwnerBits);
  if (props?.mode === undefined && props?.acl === undefined) return props;
  const { mode, acl } = keptAccess({ ...open, ...props });
  const isListed = props.acl !== undefined || JSON.stringify(acl) !== JSON.stringify(own.acl ?? []);
  const { mode: _, acl: __, ...rest } = props;
  return { ...rest, ...(props.mode !== undefined || mode !== own.mode ? { mode } : {}), ...(isListed ? { acl } : {}) };
};

/** `propsFor` of a node no visitor is kept from. */
const changedProps = (change: SubtreeChange, own: OwnAccess, keepOwnerBits: boolean): NodePropsUpdate | undefined => {
  let props = !change.acl && !change.mode ? change.props : {
    ...change.props,
    ...(change.acl ? { acl: change.acl(own.acl ?? []) } : {}),
    ...(change.mode && own.mode !== undefined ? { mode: change.mode(own.mode) } : {}),
  };
  if (props?.acl && own.commentedOwner !== undefined && own.uid !== undefined && props.uid === undefined) {
    props = { ...props, acl: withCommentedOwner(props.acl, own.uid, own.commentedOwner) };
  }
  if (own.mode !== undefined && (props?.mode !== undefined || change.hidden !== undefined)) {
    const hidden = change.hidden === undefined || own.isLink ? own.mode & MODE_HIDDEN : change.hidden ? MODE_HIDDEN : 0;
    props = { ...props, mode: ((props?.mode ?? own.mode) & ~MODE_HIDDEN) | hidden };
  }
  if (own.isOthersLink && props?.mode !== undefined) return { ...props, mode: props.mode | OPEN_LINK_MODE };
  if (!keepOwnerBits || props?.mode === undefined || own.mode === undefined) return props;
  return { ...props, mode: (own.mode & MODE_OWNER_BITS) | (props.mode & ~MODE_OWNER_BITS) };
};

/** Whether a change of access lists leaves a comment no visitor reads as it is, so that nobody is told it failed there. */
const leavesKept = (change: SubtreeChange, own: OwnAccess): boolean => {
  if (own.keptOn === undefined || change.acl === undefined || change.props || change.mode || change.hidden !== undefined) return false;
  const props = propsFor(change, own, false);
  const inOrder = (acl: readonly ModeACL[]) => JSON.stringify(acl.map(({ uid, gid, mode }) => [uid ?? null, gid ?? null, mode]).sort());
  return props?.mode === undefined && inOrder(props?.acl ?? []) === inOrder(own.acl ?? []);
};

/**
 * Apply a props change to a node and, with `recursive`, to everything below it.
 *
 * Three things it deliberately does not do:
 *
 * - **It never follows a softlink.** Children come from the hierarchy, so a
 *   softlink child is the softlink node itself, and it is written as that node
 *   rather than resolved by path. An album whose members are links to media
 *   elsewhere must not have that media rewritten from here.
 * - **It stops at a mount point.** `children` reports a mount point as the
 *   mounted root, so descending would walk into another store's tree. Those
 *   paths are recognised from `vfs.mounts` and left alone.
 * - **It stops at a pinned node.** Neither the node nor anything below it is
 *   written, which is what lets one photo stay private inside a shared album.
 *   The root is exempt: a pin defends against a change from above, not against
 *   being the subject of one. A softlink hidden with the hidden node it leads
 *   to is passed over the same way.
 *
 * A softlink someone else owns than what it is in, as a photo's to its camera, which the pipeline
 * makes and an administrator's writes have to trust, is left open to all by a change of mode, whoever
 * makes it: closed, it would be closed to the photo's owner too, and stay so once the photo is
 * shared again. Who comes as far as the link is what it is in to say. One found closed in the
 * caller's own folder or file is opened again, when they may read what it leads to.
 *
 * The writes go through `updateMany`, which takes them a batch of locks and one
 * transaction at a time — never one transaction for the subtree.
 *
 * A descendant that cannot be written is counted and the walk continues, the
 * way `chmod -R` does over files someone else owns. A failure on the **root**
 * throws instead — there is nothing useful left to do, and the caller reports
 * it as the command failing.
 *
 * A node that was hidden or is now has the softlinks to it, and to what is
 * inside it, given its access afterwards (`matchLinkAccess`), so a link does
 * not name a hidden node to whoever lists the folder it sits in.
 */
export const applySubtree = async (
  vfs: NodeVFS,
  access: Access,
  rootPath: NodePath,
  change: SubtreeChange,
  opts: SubtreeOptions = {},
): Promise<SubtreeResult> => {
  const [outcome] = await applySubtrees(vfs, access, [rootPath], change, opts);
  if (outcome.status === 'rejected') throw outcome.reason;
  return outcome.value;
};

/**
 * `applySubtree` for many roots given the same change, in one walk: a level of every subtree is
 * one `childrenMany`, and the writes are batched across all of them. Each root is written after
 * its subtree, and a root that does not resolve, or that the caller may not write, fails alone
 * with nothing of its subtree written.
 *
 * @returns one result per root, in order, counting what its own walk reached.
 */
export const applySubtrees = async (
  vfs: NodeVFS,
  access: Access,
  rootPaths: NodePath[],
  change: SubtreeChange,
  opts: SubtreeOptions = {},
): Promise<PromiseSettledResult<SubtreeResult>[]> => {
  const { signal } = opts;
  const maxFailures = opts.maxFailures ?? DEFAULT_MAX_FAILURES;

  const results: SubtreeResult[] = rootPaths.map(() => ({ updated: 0, pinned: 0, skipped: 0, failed: 0, failures: [], unhidden: 0 }));
  const fail = (root: number, path: NodePath, error: unknown, nodes = 1) => {
    const result = results[root];
    result.failed += nodes;
    if (result.failures.length < maxFailures) {
      result.failures.push({ path, message: error instanceof Error ? error.message : String(error) });
    }
  };

  const outcomes: PromiseSettledResult<SubtreeResult>[] = new Array(rootPaths.length);
  const resolved = await resolveRoots(vfs, access, rootPaths, opts.rootResolve);
  const roots: { index: number; entry: NodeEntry; node: Node }[] = [];
  resolved.forEach((outcome, index) => {
    if (outcome.status === 'rejected') outcomes[index] = outcome;
    else roots.push({ index, ...outcome.value });
  });

  // ----- 1. Read the whole tree, before a single node is written -----
  //
  // Collecting first is not tidiness, it is correctness: the walk has to *read*
  // every directory it descends into, and the change it is applying can take
  // that read away. A user relying on the other-bits to reach a folder who sets
  // it to `0770` locks themselves out of their own operation half way down, and
  // the change silently stops there. Reading the tree under the permissions
  // that existed when the command was issued removes the hazard entirely, and
  // makes the pin and mount decisions consistent for the same reason.
  //
  // The tree is read a level at a time, every directory of a level in one
  // `childrenMany`, and each node is kept as the entry its directory listed it
  // under rather than as a path: the writes then resolve nothing, and cannot
  // lose their way through a directory the change has already closed. Each node
  // is counted to the root whose walk reached it first.
  // `count` is how many children a directory holds, those the caller may not read included.
  type Target = {
    root: number;
    entry: NodeEntry;
    path: NodePath;
    acl?: ModeACL[];
    mode?: number;
    uid?: number;
    count?: number;
    isLink?: boolean;
    isOthersLink?: boolean;
    /** Closed to the caller, whose folder or file it is in: written as the administrator. */
    isClosed?: boolean;
    isFile?: boolean;
    inFile?: boolean;
    /** Of a comments folder: the owner of what its comments are on. */
    commentsOf?: number;
    /** The same, of a comment in one. */
    commentedOwner?: number;
    /** Itself, when it keeps what is said of it from visitors. */
    keeper?: Node;
    /** Of the comments on such a one, and what is below them, which no visitor reads: that one's access. */
    keptOn?: Kept;
  };
  const targets: Target[] = [];
  // What the hidden links passed over lead to: shown again, a folder may hold links marked with it.
  const linked = new Set<NodePath>();

  if (opts.recursive) {
    const mounted = new Set(vfs.mounts(access).map((mount) => mount.point.absPath));

    // A node can hang under more than one parent, so the same node can be
    // reached twice in one subtree — and, with a hard link back up, endlessly.
    // Writing it once is also the correct answer: there is one node, not one
    // per path.
    const seen = new Set<NodeId>(roots.map((root) => root.node.id));
    const opensLinks = change.props?.uid === undefined && (change.mode !== undefined || change.props?.mode !== undefined);

    const counts = await Promise.all(roots.map((root) => vfs.childCount(access, root.entry, { all: true }).catch(() => undefined)));
    // A root with nothing below it is not listed: listing takes execute, which a plain file lacks.
    let level: Target[] = roots
      .map((root, i) => ({
        root: root.index,
        entry: root.entry,
        path: rootPaths[root.index],
        uid: root.node.props.uid,
        count: counts[i],
        inFile: root.node.type === NODE_TYPE_FILE,
        keeper: keepsWords(root.node) ? root.node : undefined,
      }))
      .filter((root) => root.count !== 0);

    while (level.length > 0 && !signal?.aborted) {
      const listings = await vfs.childrenMany(access, level.map((dir) => dir.entry), { all: true });
      const unlisted = await unlistedLinks(vfs, access, level.map(({ entry, uid, count }, i) => ({ entry, uid, count, listing: listings[i] })), opensLinks);
      const next: Target[] = [];

      for (const [i, listing] of listings.entries()) {
        const dir = level[i];

        if (listing.status === 'rejected') {
          // Unreadable directory: report it once and leave its subtree alone.
          fail(dir.root, dir.path, listing.reason);
          continue;
        }

        // A listing leaves out the children the caller may not read. They are left as they are,
        // and counted, so the answer does not read as though the whole subtree changed. A hidden link
        // is not: it is passed over whoever makes the change, and the count would tell of it.
        const { closed: opened, hidden: hiddenLinks } = unlisted.get(i) ?? { closed: [], hidden: 0 };
        const hidden = (dir.count ?? 0) - listing.value.length - opened.length - hiddenLinks;
        if (hidden > 0) {
          fail(dir.root, dir.path, `${hidden} ${hidden === 1 ? 'child' : 'children'} the caller may not read left unchanged`, hidden);
        }

        for (const child of [...listing.value, ...opened]) {
          const absPath = join(dir.entry.absPath, child.name);

          if (mounted.has(absPath)) {
            results[dir.root].skipped++;
            continue;
          }

          // A link hidden with the hidden node it leads to keeps that access, as a pinned node
          // keeps its own: given the folder's, it would name the node to everyone again.
          if (isPinned(child.node) || (child.node.props.softlink && isHiddenMode(child.node.props.mode))) {
            results[dir.root].pinned++;
            const { softlink } = child.node.props;
            if (change.hidden === false && softlink) linked.add(resolve(dir.entry.absPath, softlink));
            continue;
          }

          if (seen.has(child.node.id)) {
            continue;
          }
          seen.add(child.node.id);

          // Not a mount point, so the child lives where its directory does.
          const target: Target = {
            root: dir.root,
            entry: { id: child.node.id, vfs: dir.entry.vfs, vfsAbsPath: join(dir.entry.vfsAbsPath, child.name), absPath },
            path: join(dir.path, child.name),
            acl: child.node.props.acl,
            mode: child.node.props.mode,
            uid: child.node.props.uid,
            count: child.childCount,
            isLink: child.node.props.softlink !== undefined,
            isOthersLink: opensLinks && child.node.props.softlink !== undefined && child.node.props.uid !== dir.uid,
            isClosed: opened.includes(child),
            isFile: child.node.type === NODE_TYPE_FILE && !dir.inFile,
            inFile: dir.inFile || child.node.type === NODE_TYPE_FILE,
            commentsOf: child.name === COMMENTS_DIR && child.node.type === NODE_TYPE_DIRECTORY ? dir.uid : undefined,
            commentedOwner: isComment(child.node) ? dir.commentsOf : undefined,
            keeper: keepsWords(child.node) ? child.node : undefined,
            keptOn: dir.keptOn ??
              (dir.keeper && isKeptComment({ ...dir.keeper, name: basename(dir.entry.absPath) }, { ...child.node, name: child.name }) ? dir.keeper.props : undefined),
          };
          targets.push(target);

          if (child.childCount > 0) {
            next.push(target);
          }
        }
      }

      level = next;
    }
  }

  // ----- 2. Write -----
  //
  // Refused up front rather than after the subtree has been rewritten. Failing
  // on the root is the walk failing for that root — it is what the caller aimed
  // at, and there is nothing useful left to do without it — so it must be found
  // before any work, not after.
  const writable = roots.filter((root) => {
    try {
      assertAccess(access, root.node, 'w');
      return true;
    } catch (reason) {
      outcomes[root.index] = { status: 'rejected', reason };
      return false;
    }
  });
  const written = new Set(writable.map((root) => root.index));

  const writer = opts.writer ?? access;
  const guard = opts.writer ? (node: Node) => assertAccess(access, node, 'w') : undefined;

  // Nodes whose props come out the same are written together, so a subtree sharing one list and
  // mode — the usual case — is one batched write, as a change that edits neither always is.
  //
  // A node below a root that someone else owns keeps its owner's bits and sticky bit, so a change
  // by someone who may write the subtree reaches the group's and everyone else's bits of all of it,
  // as **Can edit** sharing an album of everyone's pictures does. A root is written as asked and
  // refused if that changes its owner's bits: it is the node the caller named.
  const batchesOf = <T>(items: T[], own: (item: T) => OwnAccess, descendants: boolean) => {
    const batches = new Map<string, { props?: NodePropsUpdate; items: T[] }>();
    for (const item of items) {
      const node = own(item);
      const props = propsFor(change, node, descendants && !isAdmin(writer) && node.uid !== writer.uid);
      const key = JSON.stringify([props?.acl ?? null, props?.mode ?? null]);
      const batch = batches.get(key) ?? { props, items: [] };
      batch.items.push(item);
      batches.set(key, batch);
    }
    return [...batches.values()];
  };

  // The nodes written that were hidden before or are now, by every path the walk knows them by:
  // the links to them, and to what is inside them, are given their access afterwards.
  const hiddenTouched = new Set<NodePath>();
  const touch = (paths: NodePath[], before: number | undefined, after: number | undefined) => {
    if ((before !== undefined && isHiddenMode(before)) || (after !== undefined && isHiddenMode(after))) {
      for (const path of paths) if (path) hiddenTouched.add(path);
    }
  };

  /** Count a written file that a change which shows things again showed. */
  const tally = (root: number, before: number | undefined, after: number) => {
    if (change.hidden === false && before !== undefined && isHiddenMode(before) && !isHiddenMode(after)) results[root].unhidden++;
  };

  const reached = targets.filter((target) => written.has(target.root) && !leavesKept(change, target));
  const batches = [
    ...batchesOf(reached.filter((target) => !target.isClosed), (target) => target, true).map((batch) => ({ ...batch, writer, guard })),
    // As the administrator, so with nothing but that mode: a group or a list is the caller's to give only where they may write.
    { props: { mode: OPEN_LINK_MODE }, items: reached.filter((target) => target.isClosed), writer: { ...access, admin: true }, guard: undefined },
  ];
  for (const batch of batches) {
    const settled = await vfs.updateMany(batch.writer, batch.items.map((target) => target.entry), { props: batch.props, guard: batch.guard, signal });

    settled.forEach((outcome, i) => {
      const target = batch.items[i];
      if (outcome.status === 'fulfilled') {
        touch([target.path, target.entry.absPath], target.mode, outcome.value.props.mode);
        if (target.isFile) tally(target.root, target.mode, outcome.value.props.mode);
        results[target.root].updated++;
      } else if (!(signal?.aborted && outcome.reason === signal.reason)) {
        // A node someone else owns stops here, not the whole walk.
        fail(target.root, target.path, outcome.reason);
      }
    });
  }

  // **Roots last**, once everything below them has its access: what a root says
  // — and `access-info` reads it — is never ahead of its subtree, and a walk cut
  // short leaves it as it was, ready to be run again.
  if (!signal?.aborted) {
    for (const batch of batchesOf(writable, ({ node: { props: { acl, mode, uid } } }) => ({ acl, mode, uid }), false)) {
      const settled = await vfs.updateMany(writer, batch.items.map((root) => root.entry), { props: batch.props, attrs: change.rootAttrs, guard });
      settled.forEach((outcome, i) => {
        const { index, entry, node } = batch.items[i];
        if (outcome.status === 'rejected') {
          outcomes[index] = outcome;
          written.delete(index);
        } else {
          touch([rootPaths[index], entry.absPath], node.props.mode, outcome.value.props.mode);
          if (node.type === NODE_TYPE_FILE) tally(index, node.props.mode, outcome.value.props.mode);
          results[index].updated++;
        }
      });
    }
  }

  // A path below one already asked for is found with it; sorted, it follows that one.
  const outermost: NodePath[] = [];
  for (const path of [...hiddenTouched, ...linked].sort()) {
    if (!outermost.length || !isPathWithin(path, outermost[outermost.length - 1])) outermost.push(path);
  }
  await matchLinkAccess(vfs, outermost);

  for (const index of written) outcomes[index] = { status: 'fulfilled', value: results[index] };
  return outcomes;
};

/** The softlinks a folder's listing leaves out. */
type UnlistedLinks = {
  /**
   * Someone else's, in the caller's own folder or file, that lead to what the caller may read. A link
   * that names something they may not see is not among them, nor is a hidden or a pinned one.
   */
  closed: NodeChildEntry[];
  /** How many are hidden, with the hidden node they lead to. */
  hidden: number;
};

/**
 * The softlinks the caller's listings of `dirs` leave out, by the folder's place in `dirs`: only of a
 * folder whose listing is short of its `count`, which is read again as an administrator who
 * sees what is hidden. The closed ones are looked for with `findClosed` alone.
 */
const unlistedLinks = async (
  vfs: NodeVFS,
  access: Access,
  dirs: { entry: NodeEntry; uid?: number; count?: number; listing: PromiseSettledResult<NodeChildEntry[]> }[],
  findClosed: boolean,
): Promise<Map<number, UnlistedLinks>> => {
  const found = new Map<number, UnlistedLinks>();
  const short = dirs.flatMap(({ entry, uid, count, listing }, i) =>
    listing.status === 'fulfilled' && (count ?? 0) > listing.value.length
      ? [{ i, entry, isOwn: uid === access.uid, listed: new Set(listing.value.map((child) => child.node.id)) }]
      : []
  );
  if (short.length === 0) return found;

  const whole = await vfs.childrenMany({ ...access, admin: true, seesHidden: true }, short.map((dir) => dir.entry), { all: true });
  for (const [at, { i, entry, isOwn, listed }] of short.entries()) {
    const listing = whole[at];
    if (listing.status === 'rejected') continue;
    const links = listing.value.filter(({ node }) => node.props.softlink && !listed.has(node.id));
    const shown = links.filter(({ node }) => !isHiddenMode(node.props.mode));
    const candidates = findClosed && isOwn ? shown.filter(({ node }) => node.props.uid !== access.uid && !isPinned(node)) : [];
    const readable = await Promise.all(candidates.map(async ({ node }) => {
      const target = await vfs.get(access, resolve(entry.absPath, node.props.softlink!)).catch(() => undefined);
      return target !== undefined && verifyAccess(access, target.props, 'r');
    }));
    found.set(i, { closed: candidates.filter((_, n) => readable[n]), hidden: links.length - shown.length });
  }
  return found;
};

/**
 * The roots of a walk with their entries and nodes, as `vfs.get` would read them, each path resolved
 * to be written (`write`). A directory
 * holding many of them, and not many more besides, is listed once for all of them, so they cost
 * no path walk each; every other root is resolved by its own path, so a root in a wide directory
 * reads nothing of its siblings. A root that is a softlink to follow, a mount point, or not found
 * in its listing is resolved by its path too, which also says why one fails.
 */
const resolveRoots = async (
  vfs: NodeVFS,
  access: Access,
  paths: NodePath[],
  resolve?: NodeResolveOptions,
): Promise<PromiseSettledResult<{ entry: NodeEntry; node: Node }>[]> => {
  const outcomes: PromiseSettledResult<{ entry: NodeEntry; node: Node }>[] = new Array(paths.length);
  const byPath: number[] = [];

  const dirs = new Map<NodePath, number[]>();
  paths.forEach((path, index) => {
    if (path === '/') {
      byPath.push(index);
      return;
    }
    const indexes = dirs.get(dirname(path));
    if (indexes) indexes.push(index);
    else dirs.set(dirname(path), [index]);
  });

  const candidates = [...dirs].filter(([, indexes]) => indexes.length >= LIST_MIN_ROOTS);
  for (const [, indexes] of dirs) if (indexes.length < LIST_MIN_ROOTS) byPath.push(...indexes);

  const sized = await Promise.allSettled(candidates.map(async ([dir, indexes]) => {
    const entry = await vfs.resolveEntry(access, dir, { write: true });
    return await vfs.childCount(access, entry, { all: true }) <= LIST_RATIO * indexes.length ? entry : undefined;
  }));
  const listable = candidates.flatMap(([, indexes], i) => {
    const size = sized[i];
    if (size.status === 'fulfilled' && size.value) return [{ indexes, entry: size.value }];
    byPath.push(...indexes);
    return [];
  });

  const mounted = new Set(vfs.mounts(access).map((mount) => mount.point.absPath));
  const listings = await vfs.childrenMany(access, listable.map(({ entry }) => entry));

  for (const [i, { indexes, entry: parent }] of listable.entries()) {
    const listing = listings[i];
    if (listing.status === 'rejected') {
      byPath.push(...indexes);
      continue;
    }
    const children = new Map(listing.value.map((child) => [child.name, child]));
    for (const index of indexes) {
      const path = paths[index];
      const child = children.get(basename(path));
      if (!child || mounted.has(path) || (child.node.props.softlink && !resolve?.readlink)) {
        byPath.push(index);
        continue;
      }
      try {
        assertAccess(access, child.node, 'r');
        const entry: NodeEntry = {
          id: child.node.id,
          vfs: parent.vfs,
          vfsAbsPath: join(parent.vfsAbsPath, child.name),
          absPath: join(parent.absPath || parent.vfsAbsPath, child.name),
        };
        outcomes[index] = { status: 'fulfilled', value: { entry, node: child.node } };
      } catch (reason) {
        outcomes[index] = { status: 'rejected', reason };
      }
    }
  }

  for (const index of byPath) {
    try {
      const entry = await vfs.resolveEntry(access, paths[index], { ...resolve, write: true });
      outcomes[index] = { status: 'fulfilled', value: { entry, node: await vfs.get(access, entry) } };
    } catch (reason) {
      outcomes[index] = { status: 'rejected', reason };
    }
  }

  return outcomes;
};
