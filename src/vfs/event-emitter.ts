/**
 * VFS Event Emitter
 *
 * Provides event subscription and dispatch for VFS mutations.
 * Supports filtering by event type, node ID, path prefix, and node type.
 */

import { dirname, join, relative } from '@std/path/posix';
import { ulid } from '@std/ulid';
import { Access, shownTo, verifyAccess } from '../lib/access/mod.ts';
import { createLogger } from '../managers/logger/mod.ts';
import { isPathWithin } from './audit.ts';
import type { NodeAttrs, NodeId, NodePath } from './node.ts';
import type { EventSubscription, EventSubscriptionFilter, EventSubscriptionHandler, NodeEvent } from './types.ts';

const logger = createLogger('vfs-event-emitter');

type Subscription<T extends NodeAttrs = NodeAttrs> = {
  id: string;
  getAccess: () => Promise<Access> | Access;
  handler: EventSubscriptionHandler<T>;
  filter?: EventSubscriptionFilter;
  onElsewhere?: () => void | Promise<void>;
  /** For a filter with `followLinks`, what following `pathPrefix` found. */
  walked?: WalkedPath;
  /** Counts the walks begun, so that one overtaken by a later one is dropped. */
  walks: number;
  /** The last walk that ran to its end without being overtaken: another than `walks` is under way. */
  settled: number;
};

/**
 * The event as `access` may hear of it, or undefined when it may not: it has to be able to walk to
 * the directory holding the event's node, as a path lookup would require, and for a softlink to
 * list that directory.
 */
type EventHeardBy = (access: Access, event: NodeEvent) => Promise<NodeEvent | undefined>;

/** One of the paths a walk went along. */
export type WalkedLeg = {
  path: NodePath;
  /**
   * `path`, and every other path the hard links on the way make of it: each name of the last node
   * reached, followed by what was left to walk. They are for comparing alone: the walker may not
   * know of them, nor be allowed to.
   */
  names: NodePath[];
};

/** What following a path found. */
export type WalkedPath = {
  /** The path itself, then what each softlink on the way made of it. The last is where it leads, whether or not there is a node there. */
  legs: WalkedLeg[];
  /** The nodes on the way along any of the names: one of them given a further name gives the path one too. */
  passed: Set<NodeId>;
  /** The node it leads to; absent when there is none, or none the walker may reach. */
  id?: NodeId;
};

/** A name a node was given beside those it had, or lost while it kept others. */
export type ChangedLink = { path: NodePath; id: NodeId };

type WalkPath = (access: Access, path: NodePath) => Promise<WalkedPath>;

/**
 * Event emitter for VFS node events
 */
export class VfsEventEmitter {
  private subscriptions: Map<string, Subscription> = new Map();

  /**
   * @param heardBy Asked after the node's own mode: an event is only as
   *   visible as its node would be to a path lookup, a softlink's as it would be
   *   to a listing. Omitted, only the node's mode
   *   is checked.
   * @param walk What a filter's `followLinks` follows softlinks with. Omitted, it follows none.
   */
  constructor(private readonly heardBy?: EventHeardBy, private readonly walk?: WalkPath) {}

  /**
   * Subscribe to VFS events with optional filtering. `onElsewhere` is called when the path of a
   * filter with `followLinks` has come to lead elsewhere: to another path, another node or none.
   */
  async subscribe<T extends NodeAttrs = NodeAttrs>(
    getAccess: () => Promise<Access> | Access,
    handler: EventSubscriptionHandler<T>,
    filter?: EventSubscriptionFilter,
    onElsewhere?: () => void | Promise<void>,
  ): Promise<EventSubscription> {
    const id = ulid();
    const sub: Subscription = {
      id,
      handler: handler as EventSubscriptionHandler,
      getAccess,
      filter,
      onElsewhere,
      walks: 0,
      settled: 0,
    };
    this.subscriptions.set(id, sub);
    if (filter?.followLinks) await this.followLinks(sub);

    return {
      unsubscribe: async () => {
        this.subscriptions.delete(id);
      },
    };
  }

  /**
   * Emit an event to all matching subscribers, awaiting them all. The VFS calls
   * it only after the emitting mutation has committed and dropped its locks.
   */
  async emit<T extends NodeAttrs = NodeAttrs>(event: NodeEvent<T>): Promise<void> {
    const promises: Promise<void>[] = [];

    for (const sub of this.subscriptions.values()) {
      // Before the access check: a link leads elsewhere now, whoever may read the link itself.
      if (this.changesWalk(event, sub) && await this.followLinks(sub)) {
        promises.push(this.handle(sub, () => sub.onElsewhere?.()));
      }

      const access = await sub.getAccess();

      if (!verifyAccess(access, event.node.props, 'r')) {
        continue;
      }

      const matched = this.matchFilter(event, sub);
      if (!matched) continue;

      const heard = this.heardBy ? await this.heardBy(access, matched).catch(() => undefined) : matched;
      if (!heard) continue;

      promises.push(this.handle(sub, () => {
        const node = shownTo(access, event.node);
        const previousNode = event.previousNode && shownTo(access, event.previousNode);
        return sub.handler(node === event.node && previousNode === event.previousNode ? heard : { ...heard, node, previousNode });
      }));
    }

    await Promise.all(promises);
  }

  /**
   * Follow again the paths that pass one of `links`, or its node by another name. The event of such
   * a write carries the parent alone, so it says neither which name it was nor that one was a hard
   * link's.
   */
  async linksChanged(links: ChangedLink[]): Promise<void> {
    const paths = links.map((link) => link.path);
    const promises: Promise<void>[] = [];
    for (const sub of this.subscriptions.values()) {
      // A walk under way may have read the names before this one changed.
      const passes = sub.walks !== sub.settled || links.some((link) => sub.walked?.passed.has(link.id)) || this.passes(sub, paths);
      if (passes && await this.followLinks(sub)) promises.push(this.handle(sub, () => sub.onElsewhere?.()));
    }
    await Promise.all(promises);
  }

  /** Run what a subscriber gave, logging what it throws: the write behind the event has been made. */
  private async handle(sub: Subscription, run: () => void | Promise<void>): Promise<void> {
    try {
      await run();
    } catch (err) {
      logger.error('Event handler error', { error: err, subscriptionId: sub.id });
    }
  }

  /**
   * Find where the subscription's path leads now, and answer whether that is elsewhere than before.
   * Only a node the subscriber's own access finds counts, so that it learns of nothing it may not reach.
   */
  private async followLinks(sub: Subscription): Promise<boolean> {
    const prefix = sub.filter?.pathPrefix;
    if (!prefix || !this.walk) return false;
    const turn = ++sub.walks;
    let walked: WalkedPath;
    try {
      walked = await this.walk(await sub.getAccess(), prefix);
    } finally {
      if (turn === sub.walks) sub.settled = turn;
    }
    if (turn !== sub.walks) return false;
    const before = sub.walked;
    sub.walked = walked;
    if (before === undefined || !this.subscriptions.has(sub.id)) return false;
    // A path that led to nothing the subscriber can reach and still does has not changed for it.
    if (before.id === undefined && walked.id === undefined) return false;
    return before.id !== walked.id || before.legs.at(-1)?.path !== walked.legs.at(-1)?.path;
  }

  /** Whether the event may make the subscription's path lead elsewhere: a softlink on it changed, or a node on it came, went or was moved. */
  private changesWalk(event: NodeEvent, sub: Subscription): boolean {
    const inPlace = event.type !== 'created' && event.type !== 'deleted' && event.type !== 'moved';
    if (inPlace && !event.node.props.softlink && !event.previousNode?.props.softlink) return false;
    // A walk under way may have read the names before this move. Only for a move: told of every node
    // made, a steady stream of them would have each walk overtaken by the next.
    if (event.type === 'moved' && sub.walks !== sub.settled) return true;
    return this.passes(sub, event.fromPath === undefined ? [event.path] : [event.path, event.fromPath]);
  }

  /** Whether following the subscription's path passes one of `paths`, or may have: its first walk is still under way. */
  private passes({ walked, walks }: Subscription, paths: NodePath[]): boolean {
    if (!walked) return walks > 0;
    return walked.legs.some(({ names }) => names.some((path) => paths.some((changed) => isPathWithin(path, changed))));
  }

  /**
   * The event as a subscription's filter matches it, or undefined when it does not. One that names
   * its node by a further name of the folder followed is given the path the subscriber knows.
   */
  private matchFilter<T extends NodeAttrs>(
    event: NodeEvent<T>,
    { filter, walked }: Subscription,
  ): NodeEvent<T> | undefined {
    if (!filter) return event;

    if (filter.eventTypes && filter.eventTypes.length > 0) {
      if (!filter.eventTypes.includes(event.type)) {
        return undefined;
      }
    }

    let matched = event;
    if (filter.pathPrefix) {
      const recursive = filter.recursive !== false; // default true
      const under = (prefix: NodePath) => isPathWithin(event.path, prefix) && (recursive || event.path === prefix || dirname(event.path) === prefix);

      const ends = walked ? [walked.legs[0], walked.legs[walked.legs.length - 1]] : [];

      if (!under(filter.pathPrefix.replace(/(?<=.)\/+$/, '')) && !ends.some((leg) => under(leg.path))) {
        const leg = ends.find(({ names }) => names.some(under));
        // The folder itself, renamed where the subscriber knows it by another name: nothing moved there.
        if (!leg || (event.type === 'moved' && leg.names.includes(event.path))) return undefined;
        const known = (path: NodePath): NodePath => {
          const name = leg.names.find((name) => isPathWithin(path, name));
          return name === undefined ? path : join(leg.path, relative(name, path));
        };
        matched = { ...event, path: known(event.path), ...(event.fromPath !== undefined ? { fromPath: known(event.fromPath) } : {}) };
      }
    }

    if (filter.nodeTypes && filter.nodeTypes.length > 0) {
      if (!event.node || !filter.nodeTypes.includes(event.node.type)) {
        return undefined;
      }
    }

    return matched;
  }

  /**
   * Clear all subscriptions (for cleanup)
   */
  clear(): void {
    this.subscriptions.clear();
  }
}
