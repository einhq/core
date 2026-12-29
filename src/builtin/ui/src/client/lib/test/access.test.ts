import { assertEquals } from '@std/assert';
import { canAccess, canList, canWrite, canWriteEach, describeNodeError, isAccessDenied, type NodeOwnership, SHOWN_AS_REFUSED, writesNothing } from '../access.ts';

const readOnly: NodeOwnership = { uid: 2000, gid: 3000, mode: 0o444 };

Deno.test('canWrite hides edit affordances while identity is loading and for read-only users', () => {
  assertEquals(canWrite(readOnly, null), false);
  assertEquals(canWrite(readOnly, { uid: 2000, gids: [3000] }), false);
  assertEquals(canWrite(readOnly, { uid: 4000, gids: [5000] }), false);
});

Deno.test('canWrite recognizes owner, group, world, and administrator write access', () => {
  assertEquals(canWrite({ ...readOnly, mode: 0o644 }, { uid: 2000, gids: [] }), true);
  assertEquals(canWrite({ ...readOnly, mode: 0o464 }, { uid: 4000, gids: [3000] }), true);
  assertEquals(canWrite({ ...readOnly, mode: 0o446 }, { uid: 4000, gids: [] }), true);
  assertEquals(canWrite(readOnly, { uid: 0, gids: [] }), true);
  assertEquals(canWrite(readOnly, { uid: 4000, gids: [], admin: true }), true);
});

Deno.test('canAccess reads each class of bits, and the access list where other bits are', () => {
  const node = { uid: 2000, gid: 3000, mode: 0o750 };
  assertEquals(canAccess(node, { uid: 2000, gids: [] }, 'x'), true);
  assertEquals(canAccess(node, { uid: 4000, gids: [3000] }, 'r'), true);
  assertEquals(canAccess(node, { uid: 4000, gids: [3000] }, 'w'), false);
  assertEquals(canAccess(node, { uid: 4000, gids: [] }, 'r'), false);
  const shared = { ...node, acl: [{ gid: 5000, mode: 0o5 }] };
  assertEquals(canAccess(shared, { uid: 4000, gids: [5000] }, 'x'), true);
  assertEquals(canAccess(shared, { uid: 4000, gids: [5000] }, 'w'), false);
});

Deno.test("a group's admin writes what the administrator owns only where it names the group", () => {
  const node = { uid: 0, gid: 0, mode: 0o700, acl: [{ gid: 5000, mode: 0o5 }, { gid: 6000, mode: 0o5 }] };
  const admin = { uid: 4000, gids: [5000, 6000], adminGids: [5000, 6000] };
  assertEquals(canWrite(node, admin), false);
  assertEquals(canWrite({ ...node, adminsWrite: [5000] }, admin), true);
  assertEquals(canWrite({ ...node, adminsWrite: [5000] }, { ...admin, adminGids: [6000] }), false);
  assertEquals(canWrite({ ...node, adminsWrite: [5000] }, { ...admin, adminGids: undefined }), false);
});

Deno.test('the guest reads what is shared with everyone and writes nothing, even where other may', () => {
  const guest = { uid: 1001, gids: [1001] };
  const open = { uid: 2000, gid: 3000, mode: 0o777 };
  assertEquals(canList(open, guest), true);
  assertEquals(canList({ ...open, mode: 0o770 }, guest), false);
  assertEquals(canWrite(open, guest), false);
  assertEquals(canWriteEach([{ ownership: open }], guest), false);
  // A row whose list carried no ownership is offered to anyone signed in, not to the guest.
  assertEquals(canWriteEach([{}], { uid: 2000, gids: [] }), true);
  assertEquals(canWriteEach([{}], guest), false);
});

Deno.test('a sign-in shown as a group reads as its bits say and writes nothing, even what it owns', () => {
  const shown = { uid: 2000, gids: [3000, 7700], showAs: 7700 };
  const own = { uid: 2000, gid: 7700, mode: 0o770 };
  assertEquals(writesNothing(shown), true);
  assertEquals(writesNothing({ uid: 2000, gids: [3000] }), false);
  assertEquals(canAccess(own, shown, 'r'), true);
  assertEquals(canWrite(own, shown), false);
  assertEquals(canWriteEach([{ ownership: own }], shown), false);
  assertEquals(canWriteEach([{}], shown), false);
  // A refusal that says why is said as such, and still counts as one.
  const refused = new Error(
    "touch: Access denied for operation 'w' on node: 01ABC: shown as a group, which changes nothing (show-as --off --session stops it for the sign-in)",
  );
  assertEquals(describeNodeError(refused), SHOWN_AS_REFUSED);
  assertEquals(isAccessDenied(refused), true);
});

Deno.test('canList wants read and execute, and locks nothing before the reader is known', () => {
  const readOnly = { uid: 2000, gid: 3000, mode: 0o744 };
  assertEquals(canList(readOnly, { uid: 2000, gids: [] }), true);
  assertEquals(canList(readOnly, { uid: 4000, gids: [3000] }), false);
  assertEquals(canList(readOnly, null), true);
});

Deno.test('describeNodeError says access and absence plainly and trims the rest', () => {
  assertEquals(describeNodeError(new Error("ls: Access denied for operation 'x' on node: 01ABC")), 'You do not have permission to open this.');
  assertEquals(describeNodeError(new Error('ls: Node not found: /nowhere\n')), 'There is nothing at this path.');
  assertEquals(describeNodeError(new Error('mv: target exists\nmore detail')), 'target exists');
  assertEquals(isAccessDenied(new Error("Access denied for operation 'r' on node: 01ABC")), true);
});
