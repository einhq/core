/**
 * Time in a test, on a machine that may be doing much else: how long to wait for what must come,
 * and how to measure work without measuring the machine.
 */

import process from 'node:process';

/**
 * Milliseconds to wait for something that must happen before calling it hung. A test that passes
 * never waits it out, so it is far longer than any wait takes, on a loaded machine too. A test that
 * something was not waited for makes that something longer still.
 */
export const PATIENCE_MS = 120_000;

/**
 * The milliseconds of CPU this thread has used. The difference between two readings is what the
 * code between them cost, however long the thread stood waiting for a core: a bound on it holds on
 * a loaded machine, where the same bound on the clock does not. Code that runs in the test's own
 * thread only, as an in-process server does, not a worker.
 */
export const threadCpuMs = (): number => {
  const { user, system } = (process as unknown as { threadCpuUsage: () => { user: number; system: number } }).threadCpuUsage();
  return (user + system) / 1000;
};
