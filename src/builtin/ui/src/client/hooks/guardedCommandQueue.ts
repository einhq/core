import { type CommandQueue, createCommandQueue } from '../lib/command-queue.ts';

export type { CommandQueue, CommandQueueItem, CommandTask } from '../lib/command-queue.ts';

/**
 * A serial queue of commands (`createCommandQueue`) that no component holds, for work that goes on
 * when its page is left. While anything in it is waiting or running, closing or reloading EiN asks
 * first, whichever page is open, since what has not run yet would not run.
 */
export function createGuardedCommandQueue(): CommandQueue {
  const queue = createCommandQueue();
  // A function of this queue's own, so that emptying it leaves other queues' listeners in place.
  const guard = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    // Older browsers ask only when a message is set; none of them shows it.
    event.returnValue = '';
  };
  queue.subscribe(() => {
    if (queue.backlog() > 0) globalThis.addEventListener('beforeunload', guard);
    else globalThis.removeEventListener('beforeunload', guard);
  });
  return queue;
}
