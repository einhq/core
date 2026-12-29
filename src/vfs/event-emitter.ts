/**
 * VFS Event Emitter
 *
 * Provides event subscription and dispatch for VFS mutations.
 * Supports filtering by event type, node ID, path prefix, and node type.
 */

import { dirname } from '@std/path/posix';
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
};

/**
 * The event as `access` may hear of it, or undefined when it may not: it has to be able to walk to
 * the directory holding the event's node, as a path lookup would require, and for a softlink to
 * list that directory.
 */
type EventHeardBy = (access: Access, event: NodeEvent) => Promise<NodeEvent | undefined>;

/** What following a path found. */
export type WalkedPath = {
  /** The path itself, then what each softlink on the way made of it. The last is where it leads, whether or not there is a node there. */
  paths: NodePath[];
  /** The node it leads to; absent when there is none, or none the walker may reach. */
  id?: NodeId;
};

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

      if (!this.matchesFilter(event, sub)) {
        continue;
      }

      const heard = this.heardBy ? await this.heardBy(access, event).catch(() => undefined) : event;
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
   * Follow again the paths that pass one of `paths`: names a node was given beside those it had, or
   * lost while it kept others. The event of such a write carries the parent alone, so it says
   * neither which name it was nor that one was a hard link's.
   */
  async linksChanged(paths: NodePath[]): Promise<void> {
    const promises: Promise<void>[] = [];
    for (const sub of this.subscriptions.values()) {
      if (this.passes(sub, paths) && await this.followLinks(sub)) promises.push(this.handle(sub, () => sub.onElsewhere?.()));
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
    const walked = await this.walk(await sub.getAccess(), prefix);
    if (turn !== sub.walks) return false;
    const before = sub.walked;
    sub.walked = walked;
    if (before === undefined || !this.subscriptions.has(sub.id)) return false;
    // A path that led to nothing the subscriber can reach and still does has not changed for it.
    if (before.id === undefined && walked.id === undefined) return false;
    return before.id !== walked.id || before.paths.at(-1) !== walked.paths.at(-1);
  }

  /** Whether the event may make the subscription's path lead elsewhere: a softlink on it changed, or a node on it came, went or was moved. */
  private changesWalk(event: NodeEvent, sub: Subscription): boolean {
    const inPlace = event.type !== 'created' && event.type !== 'deleted' && event.type !== 'moved';
    if (inPlace && !event.node.props.softlink && !event.previousNode?.props.softlink) return false;
    return this.passes(sub, event.fromPath === undefined ? [event.path] : [event.path, event.fromPath]);
  }

  /** Whether following the subscription's path passes one of `paths`, or may have: its first walk is still under way. */
  private passes({ walked, walks }: Subscription, paths: NodePath[]): boolean {
    if (!walked) return walks > 0;
    return walked.paths.some((path) => paths.some((changed) => isPathWithin(path, changed)));
  }

  /**
   * Check if an event matches a subscription's filter
   */
  private matchesFilter<T extends NodeAttrs>(
    event: NodeEvent<T>,
    { filter, walked }: Subscription,
  ): boolean {
    if (!filter) return true;

    if (filter.eventTypes && filter.eventTypes.length > 0) {
      if (!filter.eventTypes.includes(event.type)) {
        return false;
      }
    }

    if (filter.pathPrefix) {
      const recursive = filter.recursive !== false; // default true
      const under = (prefix: NodePath) => isPathWithin(event.path, prefix) && (recursive || event.path === prefix || dirname(event.path) === prefix);

      const leadsTo = walked?.paths.at(-1);

      if (!under(filter.pathPrefix.replace(/(?<=.)\/+$/, '')) && (leadsTo === undefined || !under(leadsTo))) return false;
    }

    if (filter.nodeTypes && filter.nodeTypes.length > 0) {
      if (!event.node || !filter.nodeTypes.includes(event.node.type)) {
        return false;
      }
    }

    return true;
  }

  /**
   * Clear all subscriptions (for cleanup)
   */
  clear(): void {
    this.subscriptions.clear();
  }
}
