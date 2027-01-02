import type { FileTier } from '../registries/file/tier.ts';
import type { NodeId } from './node.ts';
import type { TierMove } from './node-store.ts';

/**
 * The moves of files' bytes to another storage tier, from the moment a file's node is about to name the
 * other tier until the bytes on the first are gone. Whoever is to write a file says so first
 * (`ContentChanges`) and then waits for {@link over}, and a move begins its switch only for a file that
 * nobody is writing, so one of the two always sees the other.
 */
export class TierMoves {
  /** The switches under way of each file: a second may begin before it has the node's lock, which the first holds. */
  private switching = new Map<NodeId, Set<Promise<void>>>();
  /** The copies a move makes, each until it is in place on the tier it goes to, or given up: a file has one at a time. */
  private arriving = new Map<NodeId, { to: FileTier; over: Promise<void> }>();
  /** How many switches have begun and ended: a node read at one count and used at another may name the tier its bytes have left. */
  count = 0;
  /** The moves of the files being copied, each until its node names the tier it goes to. */
  readonly copying = new Map<NodeId, TierMove>();
  /** Moves whose bytes on the first tier are still read by someone who has them open. */
  readonly read = new Map<NodeId, TierMove>();
  /** Moves that failed without an answer to which tier the node names now. */
  readonly unsettled = new Map<NodeId, TierMove>();

  /** Begins the switch of the file `id`. @returns what ends it; calling that again does nothing */
  begin(id: NodeId): () => void {
    const { promise, resolve } = Promise.withResolvers<void>();
    const switches = this.switching.get(id) ?? new Set();
    this.switching.set(id, switches.add(promise));
    this.count++;
    return () => {
      if (!switches.delete(promise)) return;
      if (switches.size === 0) this.switching.delete(id);
      this.count++;
      resolve();
    };
  }

  /** Waits until no switch of the file `id` is under way. */
  async over(id: NodeId): Promise<void> {
    while (this.switching.has(id)) await Promise.all(this.switching.get(id)!);
  }

  /**
   * Says that a copy of the file `id` may come to the tier `to`, in place of what that has. Said before it is asked
   * whether the file is being written, so that a later writer there sees it. Over at `end`, or with the scope
   * it is `using` in.
   */
  beginCopy(id: NodeId, to: FileTier): Disposable & { end(): void } {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.arriving.set(id, { to, over: promise });
    const end = () => {
      if (this.arriving.get(id)?.over === promise) this.arriving.delete(id);
      resolve();
    };
    return { end, [Symbol.dispose]: end };
  }

  /** Waits until no copy of the file `id` is to come to the tier `to`, where it would replace what is written there. */
  async arrived(id: NodeId, to: FileTier): Promise<void> {
    while (this.arriving.get(id)?.to === to) await this.arriving.get(id)!.over;
  }
}
