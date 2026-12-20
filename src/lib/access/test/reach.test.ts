import { assertEquals } from '@std/assert';
import { LINK_UID_BASE } from '../constants.ts';
import { normalizeReach, passes, REACH_EVERYONE, REACH_NOBODY, reachAccessKey, reachAdmits, reachAny, reachKey, reachNamed, reachThrough } from '../reach.ts';

Deno.test('passes: execute for others is anyone, and an account in the access list is written as owning', () => {
  assertEquals(passes({ mode: 0o755, uid: 5, gid: 6 }), ['*']);
  assertEquals(passes({ mode: 0o750, uid: 5, gid: 6 }), ['g:6', 'u:5']);
  assertEquals(passes({ mode: 0o640, uid: 5, gid: 6 }), []);
  assertEquals(passes({ mode: 0o700, uid: 5, gid: 6, acl: [{ uid: 7, mode: 1 }, { gid: 8, mode: 5 }, { uid: 9, mode: 4 }] }), ['g:8', 'u:5', 'u:7']);
  assertEquals(passes({ mode: 0o700, uid: 5, gid: 6, acl: [{ uid: LINK_UID_BASE + 3, mode: 1 }] }), [`a:${LINK_UID_BASE + 3}`, 'u:5']);
});

Deno.test('reachThrough: a directory open to anyone changes nothing, a closed one admits nobody', () => {
  const owner = reachThrough(REACH_EVERYONE, ['u:5']);
  assertEquals(owner, [[['u:5']]]);
  // 0755 and 0775 under the same parent are the same reach.
  assertEquals(reachThrough(owner, passes({ mode: 0o755, uid: 1, gid: 1 })), reachThrough(owner, passes({ mode: 0o775, uid: 1, gid: 1 })));
  assertEquals(reachThrough(owner, []), REACH_NOBODY);
});

Deno.test('normalizeReach: a set holding another is absorbed, and so is a term that admits no one new', () => {
  assertEquals(normalizeReach([[['u:5', 'g:6'], ['u:5']]]), [[['u:5']]]);
  assertEquals(normalizeReach([[['u:5'], ['g:6']], [['u:5']]]), [[['u:5']]]);
  assertEquals(normalizeReach([[['u:5'], []]]), REACH_NOBODY);
  assertEquals(normalizeReach([[['*'], ['u:5']]]), [[['u:5']]]);
  // Written in any order, the same formula has one key.
  assertEquals(reachKey(reachAny([[[['g:6']]], [[['u:5']]]])), reachKey(reachAny([[[['u:5']]], [[['g:6']]]])));
});

Deno.test('reachAdmits judges groups and a share link against the caller', () => {
  const formula = reachAny([[[['u:5'], ['g:6', 'u:5']]], [[[`a:${LINK_UID_BASE + 1}`]]]]);
  assertEquals(reachAdmits(formula, { uid: 5, gid: 5, gids: [5] }), true);
  assertEquals(reachAdmits(formula, { uid: 7, gid: 7, gids: [6] }), false);
  const link = { uid: LINK_UID_BASE + 1, gid: LINK_UID_BASE + 1, gids: [] };
  assertEquals(reachAdmits(formula, { ...link, link: { id: 'l' } }), true);
  assertEquals(reachAdmits(formula, { ...link, link: { id: 'l', expiresAt: 1 } }), false);
  assertEquals(reachNamed(formula), { uids: [5, LINK_UID_BASE + 1], gids: [] });
});

Deno.test('reachAdmits lets an account a link shows things as through as itself and as the link, while the link lasts', () => {
  const household = reachAny([[[['g:7300']]]]);
  const linked = reachAny([[[[`a:${LINK_UID_BASE + 2}`]]]]);
  const display = (expiresAt?: number) => ({
    uid: 1003,
    gid: 1003,
    gids: [1003, 7300],
    link: { id: 'k2', uid: LINK_UID_BASE + 2, ...(expiresAt !== undefined ? { expiresAt } : {}) },
  });
  assertEquals([reachAdmits(household, display()), reachAdmits(linked, display())], [true, true]);
  assertEquals([reachAdmits(household, display(1)), reachAdmits(linked, display(1))], [false, false]);
  assertEquals(reachAdmits(REACH_EVERYONE, display(1)), true);
});

Deno.test('reachAdmits lets an access showing things as a group through only where the group alone and its account both get', () => {
  const anna = { uid: 5, gid: 5, gids: [5, 6, 7] };
  const family = { ...anna, showAs: 6 };
  assertEquals(reachAdmits([[['g:6']]], family), true);
  // Its own folder and a group it has besides do not let it through.
  assertEquals(reachAdmits([[['u:5']]], family), false);
  assertEquals(reachAdmits([[['g:7']]], family), false);
  assertEquals(reachAdmits([[['g:6'], ['g:7']]], family), false);
  assertEquals(reachAdmits(REACH_EVERYONE, family), true);
  // Nor does the group, where the account itself is not let through.
  assertEquals(reachAdmits([[['g:6']]], { uid: 5, gid: 5, gids: [5], showAs: 6 }), false);
  assertEquals(reachAccessKey(family) === reachAccessKey(anna), false);
});

Deno.test('reachThrough: a hidden directory lets through only those who see hidden things, an administrator not without', () => {
  const anna = { uid: 5, gid: 5, gids: [5, 6] };
  const hidden = reachThrough(REACH_EVERYONE, ['g:6'], true);
  assertEquals(hidden, [[['g:6'], ['h']]]);
  assertEquals(reachAdmits(hidden, anna), false);
  assertEquals(reachAdmits(hidden, { ...anna, seesHidden: true }), true);
  assertEquals(reachAdmits(hidden, { uid: 0, gid: 0, gids: [0], admin: true }), false);
  assertEquals(reachAdmits(hidden, { uid: 0, gid: 0, gids: [0], admin: true, seesHidden: true }), true);
  // Open to anyone, it still takes seeing hidden things.
  assertEquals(reachThrough(REACH_EVERYONE, ['*'], true), [[['h']]]);
  assertEquals(reachNamed(hidden), { uids: [], gids: [6] });
});

Deno.test('reachThrough: below a directory nobody passes, the administrator alone gets on once something hidden is on the way', () => {
  const admin = { uid: 0, gid: 0, gids: [0], admin: true };
  // Nothing hidden: nobody, which an administrator passes all the same.
  assertEquals(reachThrough([[['u:5']]], []), REACH_NOBODY);
  assertEquals(reachAdmits(REACH_NOBODY, admin), true);
  assertEquals(reachAdmits(REACH_NOBODY, { uid: 5, gid: 5, gids: [5] }), false);
  // Hidden on the way: the administrator alone, and only seeing hidden things.
  const below = reachThrough(reachThrough(REACH_EVERYONE, ['u:5'], true), []);
  assertEquals(below, [[['!'], ['h'], ['u:5']]]);
  assertEquals(reachAdmits(below, { uid: 5, gid: 5, gids: [5], seesHidden: true }), false);
  assertEquals(reachAdmits(below, admin), false);
  assertEquals(reachAdmits(below, { ...admin, seesHidden: true }), true);
  assertEquals(reachThrough(REACH_NOBODY, [], true), [[['!'], ['h']]]);
  assertEquals(reachNamed(below), { uids: [5], gids: [] });
  // Who passes and whether it sees hidden things are part of what an access is judged by.
  assertEquals(reachAccessKey(admin) === reachAccessKey({ ...admin, seesHidden: true }), false);
});
