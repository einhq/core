import { assertEquals } from '@std/assert';
import { ADMIN_ACCESS, GUEST_ACCESS, GUEST_GID, GUEST_UID, LINK_UID_BASE } from '../constants.ts';
import { MODE_HIDDEN } from '../../mode/constants.ts';
import { linkLive, showAsParts, storedAccess, verifyAccess, withoutShowAs } from '../verify-access.ts';

const own = { uid: GUEST_UID, gid: GUEST_GID, mode: 0o777 };

Deno.test('the guest reads and traverses what its mode grants, but never writes', () => {
  assertEquals(verifyAccess(GUEST_ACCESS, own, 'r'), true);
  assertEquals(verifyAccess(GUEST_ACCESS, own, 'x'), true);
  assertEquals(verifyAccess(GUEST_ACCESS, own, 'w'), false);
  assertEquals(verifyAccess(GUEST_ACCESS, { uid: 0, gid: 0, mode: 0o000, acl: [{ uid: GUEST_UID, mode: 0o7 }] }, 'w'), false);
});

Deno.test('anyone else signed in writes where the others bit allows it', () => {
  assertEquals(verifyAccess({ uid: 1003, gid: 1003, gids: [1003] }, { uid: 0, gid: 0, mode: 0o777 }, 'w'), true);
});

Deno.test("a group's admin writes what the administrator owns only where it names the group and lets it read", () => {
  const admin = { uid: 1003, gid: 1003, gids: [1003, 5000, 6000], adminGids: [5000, 6000] };
  const mounted = { uid: 0, gid: 0, mode: 0o700, acl: [{ gid: 5000, mode: 0o5 }, { gid: 6000, mode: 0o5 }] };
  assertEquals(verifyAccess(admin, mounted, 'w'), false);
  assertEquals(verifyAccess(admin, { ...mounted, adminsWrite: [5000] }, 'w'), true);
  assertEquals(verifyAccess({ ...admin, adminGids: [6000] }, { ...mounted, adminsWrite: [5000] }, 'w'), false);
  assertEquals(verifyAccess(admin, { ...mounted, acl: [], adminsWrite: [5000] }, 'w'), false);
  assertEquals(verifyAccess({ ...admin, showAs: 5000 }, { ...mounted, adminsWrite: [5000] }, 'w'), false);
});

const LINK = LINK_UID_BASE + 1;
const album = { uid: 0, gid: 0, mode: 0o700, acl: [{ uid: LINK, mode: 0o7 }] };
const visitor = (expiresAt?: number) => ({ uid: LINK, gid: LINK, gids: [], link: { id: 'k1', ...(expiresAt !== undefined ? { expiresAt } : {}) } });

Deno.test("a link's principal reads and passes through what its entries grant, and never writes", () => {
  assertEquals(verifyAccess(visitor(), album, 'r'), true);
  assertEquals(verifyAccess(visitor(), album, 'x'), true);
  assertEquals(verifyAccess(visitor(), album, 'w'), false);
  assertEquals(verifyAccess(GUEST_ACCESS, album, 'r'), false);
  // The other bits are the system's, and it gets them like anyone; its write is refused there too.
  assertEquals(verifyAccess(visitor(), { uid: 0, gid: 0, mode: 0o757 }, 'r'), true);
  assertEquals(verifyAccess(visitor(), { uid: 0, gid: 0, mode: 0o757 }, 'w'), false);
});

Deno.test("a link's entries stop granting once it expires", () => {
  assertEquals(verifyAccess(visitor(Date.now() + 60_000), album, 'r'), true);
  assertEquals(verifyAccess(visitor(Date.now() - 1), album, 'r'), false);
  assertEquals(linkLive(visitor(1000), 999), true);
  assertEquals(linkLive(visitor(1000), 1000), false);
  assertEquals(linkLive(GUEST_ACCESS), false);
});

Deno.test("a stored access keeps the link a link's principal acts as, in no group, and nothing malformed", () => {
  assertEquals(storedAccess({ uid: LINK, gid: 5, gids: [1002], link: { id: 'k1', expiresAt: 5 } }), { uid: LINK, gid: LINK, gids: [], link: { id: 'k1', expiresAt: 5 } });
  assertEquals(storedAccess({ uid: LINK, gid: LINK, gids: [], link: { id: 'k1', expiresAt: 'soon' } }).link, { id: 'k1' });
  // A link's uid without its link is not a link's principal.
  assertEquals(storedAccess({ uid: LINK, gid: LINK, gids: [] }).uid, GUEST_UID);
});

Deno.test('a stored access holds no decision, whatever is stored', () => {
  assertEquals(storedAccess({ uid: 1003, gid: 1003, gids: [1003], sid: 's', decision: '01ARZ3NDEKTSV4RRFFQ69G5FAV' }), { uid: 1003, gid: 1003, gids: [1003], sid: 's' });
});

// A link that shows things as account 1003, a member of group 7300.
const display = (expiresAt?: number) => ({ uid: 1003, gid: 1003, gids: [1003, 7300], link: { id: 'k2', uid: LINK, ...(expiresAt !== undefined ? { expiresAt } : {}) } });

Deno.test('a link shown as an account reads what the account and the link read, while it lasts, and never writes', () => {
  const household = { uid: 0, gid: 7300, mode: 0o770 };
  const own = { uid: 1003, gid: 1003, mode: 0o700 };
  const shared = { uid: 0, gid: 0, mode: 0o700, acl: [{ uid: 1003, mode: 0o5 }] };
  for (const node of [household, own, shared, album]) assertEquals(verifyAccess(display(), node, 'r'), true);
  for (const node of [household, own, shared, album]) assertEquals(verifyAccess(display(), node, 'w'), false);
  // Expired, it keeps the other bits, which are the system's, and nothing of the account's.
  for (const node of [household, own, shared, album]) assertEquals(verifyAccess(display(Date.now() - 1), node, 'r'), false);
  assertEquals(verifyAccess(display(Date.now() - 1), { uid: 1003, gid: 1003, mode: 0o704 }, 'r'), true);
});

Deno.test('a stored access keeps the link an account is shown through, and a malformed one is the guest', () => {
  assertEquals(storedAccess({ uid: 1003, gid: 1003, gids: [1003, 7300], link: { id: 'k2', uid: LINK, expiresAt: 5 } }), display(5));
  assertEquals(storedAccess({ uid: 1003, gid: 1003, gids: [1003], link: { id: '' } }).uid, GUEST_UID);
  // Only a link's own uid is kept as the link's: an account's is not one.
  assertEquals(storedAccess({ uid: 1003, gid: 1003, gids: [1003], link: { id: 'k2', uid: 1004 } }).link, { id: 'k2' });
  assertEquals(storedAccess({ ...display(), elevated: true }).elevated, undefined);
});

Deno.test('an access showing things as a group reads only what the group alone and its account both may, and never writes', () => {
  const anna = { uid: 5, gid: 5, gids: [5, 6, 7], adminGids: [6], elevated: true };
  const family = { ...anna, showAs: 6 };
  const node = (props: { uid?: number; gid?: number; mode: number; acl?: { uid?: number; gid?: number; mode: number }[] }) => ({ uid: 5, gid: 5, ...props });
  assertEquals(verifyAccess(family, node({ gid: 6, mode: 0o750 }), 'r'), true);
  assertEquals(verifyAccess(family, node({ gid: 6, mode: 0o770 }), 'w'), false);
  // What only its account, another of its groups or every account is given is left out.
  assertEquals(verifyAccess(family, node({ mode: 0o700 }), 'r'), false);
  assertEquals(verifyAccess(family, node({ gid: 7, mode: 0o750 }), 'r'), false);
  assertEquals(verifyAccess(family, node({ gid: 1002, mode: 0o750 }), 'r'), false);
  assertEquals(verifyAccess(family, node({ uid: 0, gid: 0, mode: 0o700, acl: [{ gid: 6, mode: 0o5 }] }), 'r'), true);
  assertEquals(verifyAccess(family, node({ uid: 0, gid: 0, mode: 0o700, acl: [{ uid: 5, mode: 0o5 }] }), 'r'), false);
  assertEquals(verifyAccess(family, node({ uid: 0, gid: 0, mode: 0o755 }), 'r'), true);
  // What is its group's alone is not the family's.
  assertEquals(verifyAccess(family, node({ gid: 8, mode: 0o070 }), 'r'), false);
  // Neither an administrator's account nor a call granted the administrator's reads more.
  assertEquals(verifyAccess({ uid: 0, gid: 0, gids: [0, 6], showAs: 6, admin: true }, node({ uid: 9, gid: 9, mode: 0o700 }), 'r'), false);
  assertEquals(showAsParts(family)?.group, { uid: -1, gid: 6, gids: [6] });
  assertEquals(withoutShowAs(family), anna);
});

Deno.test('a stored access keeps the group it shows things as, and one that is no number reads as the guest', () => {
  assertEquals(storedAccess({ uid: 5, gid: 5, gids: [5, 6], showAs: 6 }), { uid: 5, gid: 5, gids: [5, 6], showAs: 6 });
  assertEquals(storedAccess({ uid: 5, gid: 5, gids: [5, 6], link: { id: 'page', route: '/' }, showAs: 6 }), {
    uid: 5,
    gid: 5,
    gids: [5, 6],
    link: { id: 'page', route: '/' },
    showAs: 6,
  });
  assertEquals(storedAccess({ uid: 5, gid: 5, gids: [5, 6], showAs: 'family' }), GUEST_ACCESS);
  assertEquals(storedAccess({ uid: GUEST_UID, gid: GUEST_GID, gids: [GUEST_GID], showAs: 6 }), GUEST_ACCESS);
});

Deno.test('a hidden node grants nothing to an access that does not see hidden things, its owner and an administrator included', () => {
  const node = { mode: 0o770 | MODE_HIDDEN, uid: 5, gid: 6 };
  const owner = { uid: 5, gid: 5, gids: [5, 6] };
  assertEquals(verifyAccess(owner, node, 'r'), false);
  assertEquals(verifyAccess({ ...owner, seesHidden: true }, node, 'w'), true);
  assertEquals(verifyAccess({ uid: 7, gid: 7, gids: [7], seesHidden: true }, node, 'r'), false);
  assertEquals(verifyAccess({ uid: 0, gid: 0, gids: [0], elevated: true }, node, 'r'), false);
  assertEquals(verifyAccess(ADMIN_ACCESS, node, 'w'), true);
  // A stored session keeps seeing them, a share link's never.
  assertEquals(storedAccess({ ...owner, seesHidden: true }).seesHidden, true);
  assertEquals(storedAccess({ ...owner, seesHidden: true, link: { id: 'x' } }).seesHidden, undefined);
});
