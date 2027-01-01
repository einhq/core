import type { NodeId } from './node.ts';
import type { TierMove } from './node-store.ts';

/**
 * The moves of files' bytes to another storage tier, from the moment a file's node is about to name the
 * other tier until the bytes on the first are gone. Whoever opens a file to write says so first
 * (`ContentChanges`) and then waits for {@link over}, and a move begins its switch only for a file that
 * nobody is writing, so one of the two always sees the other.
 */
export class TierMoves {
  private switching = new Map<NodeId, Promise<void>>();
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
    this.switching.set(id, promise);
    this.count++;
    return () => {
      if (this.switching.get(id) !== promise) return;
      this.switching.delete(id);
      this.count++;
      resolve();
    };
  }

  /** Waits until no switch of the file `id` is under way. */
  async over(id: NodeId): Promise<void> {
    while (this.switching.has(id)) await this.switching.get(id);
  }
}
