/**
 * What the open node sockets (`handlers/file-socket.ts`) were opened by, asked again while they are
 * open. A socket is checked when it opens and then keeps its handle, so what let it open can go
 * under it: its session signs out, its account is disabled or taken out of a group, or its node or a
 * folder on the way to it is moved or given to others. After each change of such a kind every socket
 * it may reach is checked as if it were opened now, and closed with 4403 when it could not be.
 */

import { NODE_SOCKET_CLOSE } from '../../lib/api/node-socket.ts';
import { ADMIN_ACCESS } from '../../lib/access/mod.ts';
import { GROUPS_PATH, USERS_PATH } from '../../lib/paths.ts';
import { createLogger } from '../../managers/logger/mod.ts';
import { isPathWithin } from '../../vfs/audit.ts';
import { changedAccessProps, type NodePath, type NodeVFS } from '../../vfs/mod.ts';
import type { NodeId } from '../../vfs/node.ts';
import type { EventSubscription, NodeEvent } from '../../vfs/types.ts';
import { isSessionNode, type SessionAttrs } from '../../vfs/types/session.ts';
import type { ServerSocket } from './ws/open-sockets.ts';

const logger = createLogger('http-socket-grants');

/** An open socket's grant: its node and the path it was opened at, the session it acts as when it does, and whether it would open now. */
type SocketGrant = { id: NodeId; path: NodePath; sessionPath?: NodePath; stands: () => Promise<boolean> };

type Held = SocketGrant & {
  end: (code: number, reason: string) => void;
  /** The nodes on the way to the socket's, and it: a change of who passes one may close it. */
  way: Set<NodeId>;
  /** The check under way, and whether something changed since it began. */
  checking?: Promise<void>;
  changed: boolean;
};

/** Whether `event` changed whom a session acts as, or ended it; every request of it touches the node. */
function signInChanged({ type, node, previousNode }: NodeEvent): boolean {
  if (type !== 'updated' || !previousNode || !isSessionNode(node)) return true;
  const signIn = ({ access, expired }: SessionAttrs) => JSON.stringify([access, expired === true]);
  return signIn(node.attrs) !== signIn(previousNode.attrs as SessionAttrs);
}

/** Whether `event` moved or removed its node, or changed who passes it. */
const passageChanged = ({ type, node, previousNode }: NodeEvent): boolean =>
  type !== 'updated' || !previousNode || changedAccessProps(previousNode.props, node.props).length > 0 || previousNode.props.softlink !== node.props.softlink;

/** Whether `event` may take away what `held` was opened by. */
function mayEnd(event: NodeEvent, held: Held): boolean {
  if (event.path === held.sessionPath) return signInChanged(event);
  if ([USERS_PATH, GROUPS_PATH].some((dir) => isPathWithin(event.path, dir) || (event.fromPath !== undefined && isPathWithin(event.fromPath, dir)))) return true;
  return held.way.has(event.node.id) && passageChanged(event);
}

export class SocketGrants {
  readonly #held = new Set<Held>();
  /** Taken while a socket is held: an instance with none open pays nothing for its writes. */
  #subscription?: Promise<EventSubscription>;

  constructor(private readonly vfs: NodeVFS) {}

  /**
   * Close `socket` once `grant` no longer stands, until it closes by itself. It is checked at once,
   * since something may have changed while it opened, and then after each change, before the write
   * that made the change returns.
   */
  hold(socket: ServerSocket, grant: SocketGrant): void {
    const held: Held = { ...grant, end: (code, reason) => socket.close(code, reason), way: new Set(), changed: false };
    this.#held.add(held);
    socket.onClose(() => this.#release(held));
    void this.#check(held);
  }

  #release(held: Held): void {
    this.#held.delete(held);
    if (this.#held.size > 0) return;
    const subscription = this.#subscription;
    this.#subscription = undefined;
    subscription?.then((taken) => taken.unsubscribe(), () => {});
  }

  async #subscribe(): Promise<void> {
    if (!this.vfs.subscribe) return;
    this.#subscription ??= this.vfs.subscribe(() => ADMIN_ACCESS, async (event) => {
      await Promise.all([...this.#held].filter((held) => mayEnd(event, held)).map((held) => this.#check(held)));
    }, { eventTypes: ['updated', 'deleted', 'moved'] });
    await this.#subscription;
  }

  /** Check `held`, again when something changes meanwhile; settles once it has been checked as things are now. */
  #check(held: Held): Promise<void> {
    held.changed = true;
    return held.checking ??= this.#checkUntilSettled(held);
  }

  async #checkUntilSettled(held: Held): Promise<void> {
    try {
      while (held.changed && this.#held.has(held)) {
        held.changed = false;
        await this.#subscribe();
        // Read before the grant is, so a change to one of them since is a change to check again for.
        held.way = await this.#wayTo(held);
        if (await held.stands()) continue;
        logger.info('closed a node socket whose access ended', { path: held.path });
        this.#end(held, NODE_SOCKET_CLOSE.forbidden, 'the access that opened the node has ended');
      }
    } catch (error) {
      logger.error('checking a node socket failed', { path: held.path, error: String(error) });
      this.#end(held, NODE_SOCKET_CLOSE.failed, 'its access could not be checked');
    } finally {
      // In the same step as the loop's end, so a change from here on begins a check of its own.
      held.checking = undefined;
    }
  }

  #end(held: Held, code: number, reason: string): void {
    this.#release(held);
    held.end(code, reason);
  }

  /** The node `id` and those on the way to it, softlinks among them: by `path`, and by every path it has now. */
  async #wayTo({ id, path }: SocketGrant): Promise<Set<NodeId>> {
    const way = new Set<NodeId>([id]);
    for (const to of new Set([path, ...(await this.vfs.resolveIdPaths(ADMIN_ACCESS, [id])).get(id) ?? []])) {
      const names = to.split('/').filter(Boolean);
      for (let at = 0; at <= names.length; at++) {
        const step = await this.vfs.resolvePath(ADMIN_ACCESS, `/${names.slice(0, at).join('/')}`, { readlink: true }).catch(() => undefined);
        if (!step) break;
        way.add(step.id);
      }
    }
    return way;
  }
}
