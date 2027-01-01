import { IdLockManager } from '../lib/async/mod.ts';
import { createLogger } from '../managers/logger/mod.ts';
import type { Settle } from '../registries/file/types.ts';

const logger = createLogger('content-changes');

/** What is changing one file's content now, and the note that says so until what the file holds is recorded. */
type Changing = {
  changes: Set<ContentChange>;
  /** Removes the latest registry's note of it, which stands for the earlier ones. */
  settle?: Settle;
  /** What the last change to record it said is not on the node. */
  unrecorded: boolean;
};

/**
 * The changes of files' content that are under way: a handle open for writing, a `replace`, a
 * `rewrite`, a hold for a program that writes the file itself.
 *
 * Each but a hold records on the node what the file holds once it has made its change. It knows that from the bytes
 * it wrote, as long as it was alone. Of two at once neither does, so each reads it back from the file,
 * and since they record one at a time, and after their own last change, the last to record is right.
 */
export class ContentChanges {
  private files = new Map<string, Changing>();
  private recordLocks = new IdLockManager();

  /** Whether a change of the content of the file `id` is under way. */
  isChanging(id: string): boolean {
    return this.files.has(id);
  }

  /**
   * Says that the content of the file `id` is about to change, to be told {@link ContentChange.end}.
   * `settled` is handed what removes the file's note once no change is left and what it holds is recorded.
   */
  begin(id: string, settled: (settle: Settle) => Promise<void>): ContentChange {
    const file = this.files.get(id) ?? { changes: new Set(), unrecorded: false };
    this.files.set(id, file);

    const change: ContentChange = {
      shared: file.changes.size > 0,
      note: async (settle) => {
        if (!settle) return;
        const earlier = file.settle;
        file.settle = settle;
        // One that stays only has the next start record the file again
        await earlier?.().catch((error) => logger.warn('an earlier note of new content is left for the next start', { error, id }));
      },
      record: (work) =>
        this.recordLocks.withLocks([id], async () => {
          file.unrecorded = true;
          file.unrecorded = !await work();
        }),
      end: async (complete) => {
        if (!file.changes.delete(change)) return;
        if (!complete) file.unrecorded = true;
        if (file.changes.size > 0) return;
        this.files.delete(id);
        if (!file.unrecorded && file.settle) await settled(file.settle);
      },
    };
    for (const other of file.changes) other.shared = true;
    file.changes.add(change);
    return change;
  }
}

export type ContentChange = {
  /** Another change of the file has been under way at the same time, so what this one wrote may not be what it holds. */
  shared: boolean;
  /** Keeps what removes a registry's note of this change, and removes the file's earlier one, so that they do not pile up. */
  note(settle: Settle | void): Promise<void>;
  /** Runs `work`, which records on the node what the file holds and says whether that is done, while no other change of it does. */
  record(work: () => Promise<boolean>): Promise<void>;
  /** Says that the change is over; not `complete` when what it left could not be told. */
  end(complete: boolean): Promise<void>;
};
