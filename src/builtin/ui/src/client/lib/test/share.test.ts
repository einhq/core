import { assertEquals } from '@std/assert';
import {
  adminsEditText,
  adminsWhoEdit,
  allDraft,
  audienceWords,
  buildDefaultSharingCommand,
  buildFollowAllCommand,
  buildHideCommand,
  buildMakePrivateCommand,
  buildReferenceCommand,
  buildShareCommand,
  closedFolderNote,
  defaultDraft,
  everyoneLevel,
  grantKey,
  groupLevel,
  HIDDEN_BIT,
  isHiddenNode,
  isPrivateMedia,
  listedGrants,
  openingDraft,
  ownershipAudience,
  ownershipVisibility,
  privateDraft,
  unhideExplain,
  visitorsSee,
  withEveryoneLevel,
  withGrant,
  withGroupLevel,
  withoutGrant,
  withVisitors,
  yourGroups,
} from '../share.ts';
import type { AccessGrant, ShareDraft } from '../share.ts';

const group = (level: AccessGrant['level'], source: AccessGrant['source'] = 'acl'): AccessGrant => ({
  kind: 'group',
  id: 1002,
  name: 'family',
  source,
  level,
});

const draft = (mode: number, grants: AccessGrant[] = []): ShareDraft => ({ mode, grants });

Deno.test('levels read the three classes of mode bits apart', () => {
  assertEquals(groupLevel(0o750), 'view');
  assertEquals(everyoneLevel(0o750), 'none');
  assertEquals(everyoneLevel(0o755), 'view');
  assertEquals(groupLevel(0o770), 'edit');
});

Deno.test('a view grant carries execute, or the node cannot be traversed', () => {
  assertEquals(withGroupLevel(0o700, 'view') & 0o070, 0o050);
  assertEquals(withGroupLevel(0o700, 'edit') & 0o070, 0o070);
  assertEquals(withGroupLevel(0o770, 'none') & 0o070, 0);
});

Deno.test('setting one class leaves the other two alone', () => {
  assertEquals(withEveryoneLevel(0o750, 'view'), 0o755);
  assertEquals(withGroupLevel(0o755, 'none'), 0o705);
});

Deno.test("removing the node's own group leaves it in the draft with no access; an entry goes", () => {
  const start = draft(0o750, [group('view', 'primary'), { kind: 'user', id: 42, name: 'anna', source: 'acl', level: 'edit' }]);

  const noGroup = withoutGrant(start, grantKey(group('view', 'primary')));
  assertEquals(noGroup.grants.map((grant) => [grant.name, grant.level]), [['family', 'none'], ['anna', 'edit']]);
  assertEquals(listedGrants(noGroup).map((grant) => grant.name), ['anna']);

  const noAnna = withoutGrant(start, 'user:acl:42');
  assertEquals(noAnna.grants.map((grant) => grant.name), ['family']);
});

Deno.test("adding the node's own group back gives it its bits rather than an entry", () => {
  const removed = draft(0o700, [group('none', 'primary')]);
  const back = withGrant(removed, { kind: 'group', id: 1002, name: 'family', level: 'view' });
  assertEquals(back.grants, [group('view', 'primary')]);

  const other = withGrant(removed, { kind: 'group', id: 1003, name: 'friends', level: 'view' });
  assertEquals(other.grants.map(grantKey), ['group:primary:1002', 'group:acl:1003']);
  // Added again, the entry is replaced, not repeated.
  assertEquals(withGrant(other, { kind: 'group', id: 1003, name: 'friends', level: 'edit' }).grants.at(-1)?.level, 'edit');
});

Deno.test("visitors see it through a grant to the guest's group, only ever to view, and are not a listed row", () => {
  assertEquals(visitorsSee(draft(0o750)), false);
  const open = withVisitors(draft(0o750), true);
  assertEquals([visitorsSee(open), open.mode, listedGrants(open)], [true, 0o750, []]);
  assertEquals(buildShareCommand('/a', open), "access-set '/a' --mode 0700 -b -m 'g:guest:rx'");
  assertEquals(visitorsSee(withVisitors(open, false)), false);
});

Deno.test('a saved draft becomes one access-set that replaces the whole list', () => {
  const command = buildShareCommand(`/archive/albums/x`, {
    mode: 0o700,
    grants: [
      group('view', 'primary'),
      { kind: 'group', id: 1003, name: 'friends', source: 'acl', level: 'view' },
      { kind: 'user', id: 42, name: 'anna', source: 'acl', level: 'edit' },
      // Dropped to no access: it must not survive as an entry.
      { kind: 'user', id: 43, name: 'eve', source: 'acl', level: 'none' },
    ],
  });

  assertEquals(
    command,
    `access-set '/archive/albums/x' --mode 0750 -b -m 'g:friends:rx' -m 'u:anna:rwx'`,
  );
});

Deno.test('grants are identified by grantee and source together', () => {
  // A node's own group can also carry an access-list entry, and the two rows
  // write to different locations — mode bits versus the list.
  const both: AccessGrant[] = [group('view', 'primary'), group('edit', 'acl')];

  const command = buildShareCommand('/x', draft(0o700, both));
  assertEquals(command, "access-set '/x' --mode 0750 -b -m 'g:family:rwx'");
});

Deno.test('the presets replace the rows: the configured default, everyone with an account, or the owner alone', () => {
  const users = { gid: 1002, groupname: 'users', title: 'Users', members: 5, role: 'everyone' as const };
  const friends = { gid: 2001, groupname: 'friends', members: 3 };
  const family: AccessGrant = { kind: 'group', id: 2000, name: 'family', source: 'primary', level: 'edit' };
  const anna: AccessGrant = { kind: 'user', id: 42, name: 'anna', source: 'acl', level: 'view' };
  const start = draft(0o775, [family, anna]);
  const node = { owner: { uid: 42, level: 'edit' as const }, group: { gid: 2000 }, groups: [users, friends] };
  const configured = (mode: number, gid: number, uid = 42) => ({ ...node, default: { mode, uid, gid, active: false } });

  assertEquals(buildShareCommand('/x', privateDraft(start)), "access-set '/x' --mode 0700 -b");
  // Everyone views through the Users group: an entry, or the bits where it is the node's own group.
  assertEquals(buildShareCommand('/x', allDraft(withVisitors(start, true), [users])), "access-set '/x' --mode 0700 -b -m 'g:users:rx'");
  const onUsers = draft(0o770, [{ ...family, id: 1002, name: 'users' }, anna]);
  assertEquals(buildShareCommand('/x', allDraft(onUsers, [users])), "access-set '/x' --mode 0750 -b");
  // The node's own owner and group: only the bits and the grants change.
  assertEquals(buildShareCommand('/x', defaultDraft(configured(0o750, 2000))), "access-set '/x' --mode 0750 -b");
  // Another group or owner is given by the server, as the settings name them.
  assertEquals(buildShareCommand('/x', defaultDraft(configured(0o750, 1002))), "access-set '/x' --mode 0750 -b --default-owner");
  assertEquals(buildShareCommand('/x', defaultDraft(configured(0o700, 2000, 7))), "access-set '/x' --mode 0700 -b --default-owner");
  // The other bits are shown, and written, as the Users group's grant, as a node opened with them is.
  assertEquals(buildShareCommand('/x', defaultDraft(configured(0o755, 2001))), "access-set '/x' --mode 0750 -b --default-owner -m 'g:users:rx'");
  // A node already on the default opens on the default's draft, so the preset reads as chosen.
  const stored = { mode: 0o750, grants: [{ ...family, id: 1002, name: 'users', level: 'view' as const }], groups: [users] };
  assertEquals(buildShareCommand('/x', openingDraft(stored)), buildShareCommand('/x', defaultDraft({ ...configured(0o750, 1002), group: { gid: 1002 } })));
});

Deno.test('a selection is saved in one access-set, kept apart from the album and its link', () => {
  const command = buildShareCommand(['/a/1.jpg', '/a/2.jpg'], draft(0o700, [group('none', 'primary')]), { pin: true, dropLinks: true });
  assertEquals(command, "access-set '/a/1.jpg' '/a/2.jpg' --mode 0700 -b --drop-links --pin");
  assertEquals(buildReferenceCommand(['/a/1.jpg'], '/a'), "access-set '/a/1.jpg' --reference '/a' --unpin");
});

Deno.test('every exception in an album is shared like it in one access-set, those not listed too', () => {
  assertEquals(buildFollowAllCommand('/a'), "access-set '/a' --pinned-below --reference '/a' --unpin");
});

Deno.test('visibility is public with a link, restricted short of every account, private for the owner alone', () => {
  const at = (mode: number, gid: number, acl?: { mode: number; uid?: number; gid?: number }[], guests = false) =>
    ownershipVisibility({ mode, uid: 1, gid, ...(acl ? { acl } : {}) }, guests);

  assertEquals(at(0o700, 1002), 'private');
  assertEquals(at(0o750, 1002), null);
  assertEquals(at(0o750, 2000), 'restricted');
  assertEquals(at(0o700, 2000, [{ gid: 1002, mode: 0o5 }]), null);
  assertEquals(at(0o700, 2000, [{ uid: 2, mode: 0o5 }]), 'restricted');
  // An entry naming a share link's principal, from `LINK_UID_BASE` up.
  assertEquals(at(0o700, 2000, [{ uid: 0x40000000, mode: 0o5 }]), 'public');
  // The other bits reach every account and no one else; visitors are the guest's group's grant.
  assertEquals(at(0o705, 2000), null);
  assertEquals(at(0o705, 2000, undefined, true), null);
  assertEquals(at(0o700, 2000, [{ gid: 1001, mode: 0o5 }], true), 'public');
  assertEquals(at(0o700, 2000, [{ gid: 1001, mode: 0o5 }]), 'restricted');
});

Deno.test('the access dialog says when a folder keeps out those given access', () => {
  assertEquals(closedFolderNote({}, false), undefined);
  assertEquals(closedFolderNote({ reached: { mode: 0o700, uid: 1, gid: 1002 } }, false)?.includes('only its owner'), true);
  assertEquals(closedFolderNote({ reached: { mode: 0o700, uid: 1, gid: 1002, acl: [{ gid: 2000, mode: 0o5 }] } }, false)?.includes('not everyone'), true);
});

Deno.test('your groups are those you are in, without built-in, feature and personal ones', () => {
  const groups = [
    { groupname: 'users', gid: 1002, members: 4, role: 'everyone' as const },
    { groupname: 'devices', gid: 1500, members: 2, feature: true as const },
    { groupname: 'jon', gid: 2000, members: 1 },
    { groupname: 'sailing', gid: 2002, title: 'Sailing club', members: 3 },
    { groupname: 'cousins', gid: 2003, members: 5 },
    { groupname: 'work', gid: 2004, members: 2 },
    { groupname: 'cousins-too', gid: 2003, members: 5 },
  ];
  assertEquals(yourGroups(groups, { uid: 2000, gids: [2000, 1002, 1500, 2002, 2003] }).map((group) => group.groupname), ['cousins', 'sailing']);
  assertEquals(yourGroups(groups, null), []);
});

Deno.test("an audience names the access list's groups and people, and the node's group unless it is its owner's primary", () => {
  const primary = (uid: number) => (uid === 1 ? 2000 : undefined);
  const at = (mode: number, gid: number, acl?: { mode: number; uid?: number; gid?: number }[]) => ownershipAudience({ mode, uid: 1, gid, ...(acl ? { acl } : {}) }, primary);

  // The owner's own group is where everything starts: nothing to name.
  assertEquals(at(0o750, 2000), { groups: [], people: [] });
  assertEquals(at(0o750, 2001), { groups: [{ gid: 2001, level: 'view' }], people: [] });
  assertEquals(at(0o770, 2001, [{ gid: 2002, mode: 0o5 }, { gid: 2001, mode: 0o5 }]), {
    groups: [{ gid: 2001, level: 'edit' }, { gid: 2002, level: 'view' }],
    people: [],
  });
  // Not the Users or visitors groups, a share link, the owner, or an entry that gives nothing.
  assertEquals(at(0o700, 2000, [{ gid: 1002, mode: 0o5 }, { gid: 1001, mode: 0o5 }, { uid: 0x40000000, mode: 0o5 }, { uid: 1, mode: 0o7 }, { gid: 2003, mode: 0 }]), {
    groups: [],
    people: [],
  });
  assertEquals(at(0o700, 2000, [{ uid: 5, mode: 0o7 }]), { groups: [], people: [{ uid: 5, level: 'edit' }] });
});

Deno.test('an audience in words: the first names, then a count that includes groups the viewer cannot name', () => {
  assertEquals(audienceWords(['A', 'B', 'C'], 0, 2), 'A, B +1');
  assertEquals(audienceWords(['A'], 0, 2), 'A');
  assertEquals(audienceWords(['A', 'B'], 2, 1), 'A +3');
  assertEquals(audienceWords([], 1, 2), '1 other group');
  assertEquals(audienceWords([], 3, 2), '3 other groups');
  assertEquals(audienceWords([], 0, 2), '');
});

Deno.test("the other bits open as the Users group's grant and are saved there", () => {
  const groups = [{ groupname: 'users', gid: 1002, members: 3, role: 'everyone' as const }];
  const own = (gid: number, level: AccessGrant['level']): AccessGrant => ({ kind: 'group', id: gid, name: gid === 1002 ? 'users' : 'anna', source: 'primary', level });

  // Already the node's group: the other bits only go.
  const onUsers = openingDraft({ mode: 0o755, grants: [own(1002, 'view')], groups });
  assertEquals(buildShareCommand('/a', onUsers), "access-set '/a' --mode 0750 -b");

  // Another group: the accounts outside it keep what the other bits gave them, through the Users group.
  const onAnna = openingDraft({ mode: 0o755, grants: [own(1003, 'view')], groups });
  assertEquals(buildShareCommand('/a', onAnna), "access-set '/a' --mode 0750 -b -m 'g:users:rx'");

  // The higher of the two, where the Users group is granted less than the other bits give.
  const less = openingDraft({ mode: 0o757, grants: [own(1003, 'view'), { ...own(1002, 'view'), source: 'acl' }], groups });
  assertEquals(buildShareCommand('/a', less), "access-set '/a' --mode 0750 -b -m 'g:users:rwx'");
});

Deno.test("a group's admins edit what it may only view, unless the administrator owns it", () => {
  const groups = [{ groupname: 'family', gid: 1002, members: 4, admins: [{ username: 'anna', title: 'Anna Andersson' }, { username: 'bo' }] }];
  assertEquals(adminsWhoEdit(group('view'), groups, 1005), { names: ['Anna Andersson', 'bo'] });
  assertEquals(adminsWhoEdit(group('view'), groups), { names: ['Anna Andersson', 'bo'] });
  assertEquals(adminsWhoEdit(group('edit'), groups, 1005), undefined);
  assertEquals(adminsWhoEdit(group('view'), groups, 0), undefined);
  // In a mount for the group they do, and the stored grant says so.
  assertEquals(adminsWhoEdit({ ...group('view'), admins: 2 }, groups, 0), { names: ['Anna Andersson', 'bo'] });
  // Where the groups are not listed, as for a reader who may not change it, the stored grant counts them.
  assertEquals(adminsWhoEdit({ ...group('view'), admins: 2 }, [], 1005), { count: 2 });
  assertEquals(adminsWhoEdit(group('view'), [], 1005), undefined);
  assertEquals(adminsWhoEdit({ kind: 'user', id: 1002, level: 'view' }, groups, 1005), undefined);
});

Deno.test('the admins who edit are named, the rest counted', () => {
  assertEquals(adminsEditText({ names: ['Anna'] }), 'Its admin Anna can edit');
  assertEquals(adminsEditText({ names: ['Anna', 'Bo'] }), 'Its admins Anna and Bo can edit');
  assertEquals(adminsEditText({ names: ['Anna', 'Bo', 'Cecilia'] }), 'Its admins Anna, Bo and Cecilia can edit');
  assertEquals(adminsEditText({ names: ['Anna', 'Bo', 'Cecilia', 'Dag'] }), 'Its admins Anna, Bo and 2 more can edit');
  assertEquals(adminsEditText({ count: 1 }), 'Its admin can edit');
  assertEquals(adminsEditText({ count: 3 }), 'Its 3 admins can edit');
});

Deno.test("private is its owner's alone and hidden is apart from it: each made in one access-set", () => {
  assertEquals(isPrivateMedia({ mode: 0o700, uid: 42 }, 42), true);
  assertEquals(isPrivateMedia({ mode: 0o700 | HIDDEN_BIT, uid: 42 }, 42), true);
  // Shared, or someone else's, it is not; hidden or not says nothing of it.
  assertEquals(isPrivateMedia({ mode: 0o750, uid: 42 }, 42), false);
  assertEquals(isPrivateMedia({ mode: 0o700, uid: 42, acl: [{ gid: 6, mode: 4 }] }, 42), false);
  assertEquals(isPrivateMedia({ mode: 0o700, uid: 7 }, 42), false);
  assertEquals(isHiddenNode({ mode: 0o750 | HIDDEN_BIT }), true);
  assertEquals(buildMakePrivateCommand(['/a/1.jpg', '/a/2.jpg']), "access-set '/a/1.jpg' '/a/2.jpg' --mode 0700 -b --drop-links --pin");
  // An album alone: what it holds keeps its own access for when it is shared again.
  assertEquals(buildMakePrivateCommand(['/a'], { container: true }), "access-set '/a' --mode 0700 -b --drop-links --pin --no-recursive");
  assertEquals(buildHideCommand(['/a/1.jpg', '/a'], true), "access-set '/a/1.jpg' '/a' --hide");
  assertEquals(buildHideCommand(['/a/1.jpg'], false), "access-set '/a/1.jpg' --unhide");
  assertEquals(buildDefaultSharingCommand('/a', 'users', 0o750), "access-set '/a' --group 'users' --mode 0750 -b --unpin --no-recursive");
  assertEquals(buildReferenceCommand(['/a/1.jpg'], '/a'), "access-set '/a/1.jpg' --reference '/a' --unpin");
});

Deno.test('a save hides or shows the node only when the draft says so', () => {
  const primary: AccessGrant = { kind: 'group', id: 7501, name: 'family', source: 'primary', level: 'view' };
  const stored = openingDraft({ mode: 0o750 | HIDDEN_BIT, grants: [primary], groups: [] });
  assertEquals(buildShareCommand('/a', stored), "access-set '/a' --mode 0750 -b");
  assertEquals(buildShareCommand('/a', { ...stored, hide: false }), "access-set '/a' --mode 0750 -b --unhide");
  assertEquals(buildShareCommand('/a', { ...stored, hide: true }, { noRecursive: true }), "access-set '/a' --mode 0750 -b --no-recursive --hide");
});

Deno.test('the owner alone gets their bits back, rather than nobody seeing it at all', () => {
  const primary: AccessGrant = { kind: 'group', id: 7501, name: 'family', source: 'primary', level: 'edit' };
  const stored = openingDraft({ mode: 0o070, grants: [primary], groups: [] });
  assertEquals(buildShareCommand('/a/1.jpg', privateDraft(stored)), "access-set '/a/1.jpg' --mode 0700 -b");
});

Deno.test('unhideExplain: says how many files show again and how many stay hidden', () => {
  assertEquals(unhideExplain({ shows: 1, stays: 0 }), '1 hidden file in it shows again with it, whether hidden with it, added later or hidden by itself.');
  assertEquals(
    unhideExplain({ shows: 12, stays: 2 }),
    '12 hidden files in it show again with it, whether hidden with it, added later or hidden by itself. 2 files stay hidden: someone else owns them, or they have their own access.',
  );
  assertEquals(unhideExplain({ shows: 0, stays: 1 }), 'No hidden file in it shows again with it. 1 file stays hidden: someone else owns it, or it has its own access.');
});
