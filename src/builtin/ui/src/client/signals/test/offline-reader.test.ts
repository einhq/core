import { assertEquals, assertNotEquals } from '@std/assert';
import type { Whoami } from '@ein/api';
import { readerOf } from '../offline.ts';

const whoami = (fields: Partial<Whoami>): Whoami => ({
  id: 'u1',
  username: 'anna',
  uid: 1001,
  admin: false,
  gids: [1001, 1002],
  adminGids: [],
  privateGids: [],
  elevated: false,
  mayElevate: false,
  ...fields,
});

Deno.test('what this device keeps is kept apart for each set of private groups a sign-in has on, and for none', () => {
  const off = readerOf(whoami({ privateGids: [7501] }));
  const on = readerOf(whoami({ privateGids: [7501], gids: [1001, 1002, 7501] }));
  assertEquals(off, readerOf(whoami({})));
  assertNotEquals(on, off);
  assertEquals(readerOf(whoami({ username: 'guest' })), null);
});
