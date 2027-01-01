import { assertEquals, assertStrictEquals } from '@std/assert';
import { LINK_UID_BASE } from '../constants.ts';
import { REACH_EVERYONE, REACH_NOBODY } from '../reach.ts';
import { narrowToReach } from '../reached-ownership.ts';

const LINK = LINK_UID_BASE + 1;
const shared = { uid: 5, gid: 1002, mode: 0o775 };

Deno.test('narrowToReach: open folders change nothing, and one only the owner passes leaves the owner', () => {
  const listed = { ...shared, acl: [{ gid: 7, mode: 5 }, { uid: 9, mode: 7 }, { uid: LINK, mode: 5 }, { gid: 1001, mode: 5 }] };
  assertEquals(narrowToReach(listed, REACH_EVERYONE), listed);
  assertEquals(narrowToReach(listed, [[['u:5']]]), { uid: 5, gid: 1002, mode: 0o700 });
  assertEquals(narrowToReach(listed, REACH_NOBODY), { uid: 5, gid: 1002, mode: 0o700 });
  // The owner's own group is the owner.
  assertEquals(narrowToReach(shared, [[['g:5', 'u:5']]]), { uid: 5, gid: 1002, mode: 0o700 });
  // What hides the node says nothing of who it is shared with.
  assertEquals(narrowToReach(listed, [[['h']]]), listed);
});

Deno.test('narrowToReach: what every account is given is left to those a folder names', () => {
  assertEquals(narrowToReach({ ...shared, mode: 0o750 }, [[['g:7', 'u:5', 'u:9']]]), { uid: 5, gid: 1002, mode: 0o700, acl: [{ gid: 7, mode: 5 }, { uid: 9, mode: 5 }] });
  assertEquals(narrowToReach({ uid: 5, gid: 5, mode: 0o705 }, [[['g:1002', 'u:5']]]), { uid: 5, gid: 5, mode: 0o705 });
  // A folder's owner is named once, not by its own group too.
  assertEquals(narrowToReach(shared, [[['g:9', 'u:9']]]), { uid: 5, gid: 1002, mode: 0o700, acl: [{ uid: 9, mode: 7 }] });
});

Deno.test('narrowToReach: the same ownership comes back where nobody it names is kept out', () => {
  const mounted = { ...shared, acl: [{ gid: 7, mode: 5 }], adminsWrite: [7] };
  assertStrictEquals(narrowToReach(mounted, REACH_EVERYONE), mounted);
  assertStrictEquals(narrowToReach(mounted, [[['g:1002', 'u:5']]]), mounted);
});

Deno.test('narrowToReach: a group, an account and a link stay where the folder lets them, or may let them, in', () => {
  const listed = { uid: 5, gid: 7, mode: 0o750, acl: [{ uid: 9, mode: 7 }, { uid: LINK, mode: 5 }] };
  assertEquals(narrowToReach(listed, [[['g:1002', 'u:5']]]), { uid: 5, gid: 7, mode: 0o750, acl: [{ uid: 9, mode: 7 }] });
  assertEquals(narrowToReach(listed, [[[`a:${LINK}`, 'u:5']]]), { uid: 5, gid: 7, mode: 0o700, acl: [{ uid: LINK, mode: 5 }] });
  assertEquals(narrowToReach(listed, [[['u:5', 'u:8']]]), { uid: 5, gid: 7, mode: 0o700, acl: [{ uid: 8, mode: 5 }] });
});

Deno.test('narrowToReach: each way to the node adds those it lets in', () => {
  assertEquals(narrowToReach({ ...shared, mode: 0o750 }, [[['u:9']], [['g:7']]]), { uid: 5, gid: 1002, mode: 0o700, acl: [{ uid: 9, mode: 5 }, { gid: 7, mode: 5 }] });
});
