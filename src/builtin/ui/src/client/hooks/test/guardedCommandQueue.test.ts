import { assertEquals } from '@std/assert';
import { createGuardedCommandQueue } from '../guardedCommandQueue.ts';

/** Whether something asks before EiN is closed. */
const asks = () => !globalThis.dispatchEvent(new Event('beforeunload', { cancelable: true }));

Deno.test('a guarded queue asks before EiN is closed while anything in it waits or runs', async () => {
  const [one, other] = [createGuardedCommandQueue(), createGuardedCommandQueue()];
  assertEquals(asks(), false);
  const gate = Promise.withResolvers<void>();
  one.enqueue({ label: 'one', run: () => gate.promise });
  other.enqueue({ label: 'other', run: () => Promise.reject(new Error('no connection')) });
  await other.idle();
  assertEquals(asks(), true);
  gate.resolve();
  await one.idle();
  assertEquals(asks(), false);
});
