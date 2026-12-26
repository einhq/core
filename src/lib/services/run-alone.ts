/**
 * The runs of services in this process, one at a time by name. A service that is restarted may start
 * before its last run has put its work away: the new run waits for that one to end.
 */

/** What `runAlone` needs of the command that is the service. */
type ServiceCommand = { onInterrupt(handler: (() => void) | null): void; writeError(data: string): Promise<void> };

/** A run of a service: whether it has been told to stop, and when it and those before it have ended. */
type Run = { stop: AbortSignal; ended: Promise<void> };

/** The newest run of each service that has not ended, by the service's name. */
const runs = new Map<string, Run>();

/**
 * Run `service` as `name` until it ends, giving it the signal that aborts when `cmd` is told to stop;
 * answers the command's exit code. While another run of `name` goes on it is refused, with 1; one
 * that has been told to stop is waited for, unless `cmd` is told to stop meanwhile.
 */
export const runAlone = async (cmd: ServiceCommand, name: string, service: (stop: AbortSignal) => Promise<void>): Promise<number> => {
  const before = runs.get(name);
  if (before && !before.stop.aborted) {
    await cmd.writeError(`${name}: already running\n`);
    return 1;
  }
  const stopping = new AbortController();
  const told = Promise.withResolvers<void>();
  const over = Promise.withResolvers<void>();
  const run: Run = { stop: stopping.signal, ended: Promise.all([before?.ended, over.promise]).then(() => {}) };
  runs.set(name, run);
  run.ended.then(() => runs.get(name) === run && runs.delete(name));
  cmd.onInterrupt(() => {
    stopping.abort();
    told.resolve();
  });
  try {
    if (before) {
      await cmd.writeError(`${name}: waiting for the run before this one to end\n`).catch(() => {});
      await Promise.race([before.ended, told.promise]);
    }
    if (!run.stop.aborted) await service(run.stop);
    return 0;
  } finally {
    // A run that ended by itself is not going on either: one started before `runs` forgets it is not refused.
    stopping.abort();
    over.resolve();
  }
};
