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
  seesHidden: false,
  elevated: false,
  mayElevate: false,
  ...fields,
});

Deno.test('what this device keeps is kept apart for a sign-in showing hidden things, and for none', () => {
  const off = readerOf(whoami({}));
  const on = readerOf(whoami({ seesHidden: true }));
  assertNotEquals(on, off);
  assertEquals(readerOf(whoami({ username: 'guest' })), null);
});
