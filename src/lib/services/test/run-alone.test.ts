/**
 * The runs of a service one at a time: one beside a run that goes on is refused, one after a run
 * told to stop waits for it, and one stopped while it waits ends at once without letting the next
 * start beside the first.
 */
import { assertEquals } from '@std/assert';
import { runAlone } from '../run-alone.ts';

/** A command that keeps what it says, and can be told to stop. */
const command = () => {
  let interrupt = () => {};
  const said: string[] = [];
  return {
    said,
    stop: () => interrupt(),
    onInterrupt: (handler: (() => void) | null) => void (interrupt = handler ?? (() => {})),
    writeError: (text: string) => Promise.resolve(void said.push(text)),
  };
};

Deno.test('a service runs one at a time, each run after the one told to stop', async () => {
  const [first, beside, second, third] = [command(), command(), command(), command()];
  const work = Promise.withResolvers<void>();
  const begun: string[] = [];
  const service = (name: string, until?: Promise<void>) => async () => {
    begun.push(name);
    await until;
  };

  const one = runAlone(first, 'test', service('first', work.promise));
  assertEquals(await runAlone(beside, 'test', service('beside')), 1);
  assertEquals(beside.said, ['test: already running\n']);

  first.stop();
  const two = runAlone(second, 'test', service('second'));
  second.stop();
  assertEquals(await two, 0);
  const three = runAlone(third, 'test', service('third'));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assertEquals(begun, ['first']);

  work.resolve();
  assertEquals(await Promise.all([one, three]), [0, 0]);
  assertEquals(begun, ['first', 'third']);
  assertEquals(await runAlone(command(), 'test', service('fourth')), 0);
});
