/**
 * Auth command coverage: user and group management, whoami, login/logout.
 */

import { assertEquals, assertStringIncludes } from '@std/assert';
import { decodeBase64 } from '@std/encoding/base64';
import { toText } from '@std/streams/to-text';
import { ADMIN_ACCESS } from '../../../../lib/access/mod.ts';
import { createTestContext, type ShellClient, testCommands } from '../../../../testing/mod.ts';

const testCtx = createTestContext();
let client: ShellClient;

Deno.test({
  name: 'auth commands',
  sanitizeResources: false,
  sanitizeOps: false,
}, async (t) => {
  await testCtx.setup();
  client = await testCtx.server.createShellClient();
  const cmd = testCommands(client);

  try {
    await t.step('user-create creates user with own group', async () => {
      await cmd.shouldSucceed('user-create alice --uid 3000');

      const info = await client.execJson<{ uid: number; name: string }>('attrs /etc/users/alice');
      assertEquals(info.uid, 3000);

      const exists = await client.exec('user-exists alice');
      assertEquals(exists.success, true);
      await cmd.shouldFail('user-exists nobody-here');
    });

    await t.step('duplicate user-create fails', async () => {
      await cmd.shouldFail('user-create alice');
    });

    await t.step('user-passwd sets a password that login accepts', async () => {
      await cmd.shouldSucceed('user-passwd alice --new-password hunter2');
      await cmd.shouldSucceed(`ln -s /archive/people/Alice /etc/users/alice/person`);

      const alice = await testCtx.server.createShellClient({ username: 'alice', password: 'hunter2' });
      try {
        const who = await alice.execJson<{ username: string; uid: number; admin: boolean; personPath?: string }>('user-whoami');
        assertEquals(who.username, 'alice');
        assertEquals(who.uid, 3000);
        assertEquals(who.admin, false);
        assertEquals(who.personPath, `/archive/people/Alice`);
      } finally {
        alice.close();
      }
    });

    await t.step("user-passwd hashes at the process's cost, not one exported in the shell", async () => {
      await cmd.shouldSucceed('export CFG_PASSWORD_HASH_LOGN=1 && user-passwd alice --new-password hunter2');
      const handle = await testCtx.context.vfs.open(ADMIN_ACCESS, '/etc/users/alice/.password', { mode: 'r' });
      const stored = decodeBase64((await toText(handle.readable)).trim());
      await handle.close();
      // Byte 7 of scrypt's format is logN; the test tier's process sets 10.
      assertEquals(stored[7], 10);
    });

    await t.step('user-whoami reports the access context administrator flag', async () => {
      const who = await client.execJson<{ username: string; admin: boolean }>('user-whoami');
      assertEquals(who.username, 'admin');
      assertEquals(who.admin, true);
    });

    await t.step("user-id --uid reports that user's own primary group", async () => {
      const id = await client.execJson<{ uid: number; user: string; gid: number; group: string }>('user-id --uid 3000');
      assertEquals(id.uid, 3000);
      assertEquals(id.user, 'alice');
      assertEquals(id.gid, 3000);
      assertEquals(id.group, 'alice');
    });

    await t.step('a wrong password, an unknown account and an account without a password fail alike', async () => {
      await cmd.shouldSucceed('user-create nopass');
      const guest = await testCtx.server.createShellClient({ login: false });
      try {
        for (const attempt of ['login alice wrongpass', 'login nobody-here hunter2', 'login nopass hunter2']) {
          const result = await guest.exec(attempt);
          assertEquals(result.success, false, attempt);
          assertStringIncludes(result.error ?? '', 'login: authentication failed', attempt);
        }
      } finally {
        guest.close();
        await cmd.shouldSucceed('user-delete nopass');
      }
    });

    await t.step('login changes access, logout reverts to guest', async () => {
      const shell = await testCtx.server.createShellClient({ login: false });
      try {
        // Guest has no user node, so whoami fails before login
        assertEquals((await shell.exec('user-whoami')).success, false);

        await shell.exec('login alice hunter2');
        const during = await shell.execJson<{ uid: number; username: string }>('user-whoami');
        assertEquals(during.username, 'alice');

        await shell.exec('logout');
        assertEquals((await shell.exec('user-whoami')).success, false);
      } finally {
        shell.close();
      }
    });

    await t.step('a password given as - is read from stdin, a line for each', async () => {
      const shell = await testCtx.server.createShellClient({ login: false });
      try {
        assertEquals((await shell.exec('login alice -', { stdin: 'wrongpass\n' })).success, false);
        assertEquals((await shell.exec('login alice -', { stdin: 'hunter2\n' })).success, true);
        assertEquals((await shell.execJson<{ username: string }>('user-whoami')).username, 'alice');

        // The current password is the first line, whichever flag comes first.
        const changed = await shell.exec('user-passwd alice --new-password=- --old-password=-', { stdin: 'hunter2\r\nhunter3\n' });
        assertEquals(changed.success, true, changed.error);
        assertEquals((await shell.exec('user-passwd alice --old-password=- --new-password=-', { stdin: 'hunter3\nhunter2' })).success, true);
        assertEquals((await shell.exec('user-passwd alice --old-password=- --new-password=-', { stdin: 'wrong\nhunter4' })).success, false);
      } finally {
        shell.close();
      }
    });

    await t.step('group lifecycle: create, add member, check, remove member', async () => {
      await cmd.shouldSucceed('group-create staff --gid 7000');
      await cmd.shouldSucceed('group-add-member staff alice');

      const isMember = await client.exec('group-is-member staff alice');
      assertEquals(isMember.success, true);

      const members = await client.execString('group-members staff');
      assertEquals(members.includes('alice'), true);

      const page = await client.execJson<{ members: { username: string; personPath?: string }[]; total: number }>('group-members --limit=1 staff');
      assertEquals(page.total, 1);
      assertEquals(page.members.map((member) => member.username), ['alice']);
      // A member's `person` link is answered as is, though no person is there yet.
      assertEquals(page.members[0].personPath, '/archive/people/Alice');
      await cmd.shouldFail('group-members --limit=51 staff');

      await cmd.shouldSucceed('group-remove-member staff alice');
      await cmd.shouldFail('group-is-member staff alice');
    });

    await t.step('group-delete removes the group', async () => {
      await cmd.shouldSucceed('group-create doomed');
      await cmd.shouldSucceed('group-delete doomed');
      await cmd.shouldFail('group-exists doomed');
    });

    await t.step('user-delete removes the user', async () => {
      await cmd.shouldSucceed('user-create shortlived');
      await cmd.shouldSucceed('user-delete shortlived');
      await cmd.shouldFail('user-exists shortlived');
      // Its own group goes with it.
      await cmd.shouldFail('group-exists shortlived');
    });

    await t.step('user-delete hands what the user owned to another user and drops ACL entries naming them', async () => {
      await cmd.shouldSucceed('user-create leaver --uid 2100');
      await cmd.shouldSucceed('user-create heir --uid 2101');
      await cmd.shouldSucceed('mknode -t directory -o 2100 -g 2100 /left');
      await cmd.shouldSucceed('mknode -t directory /granted');
      await cmd.shouldSucceed('acl -m u:leaver:rx -m g:leaver:rx -m u:alice:r /granted');

      const deleted = await client.execJson<{ to: string; owned: number; acl: number; group?: { deleted: boolean } }>(
        'user-delete leaver --to heir',
      );
      assertEquals(deleted.to, 'heir');
      assertEquals(deleted.acl, 1);
      assertEquals(deleted.group?.deleted, true);

      // The uid to the heir, the gid of the user's own group to the heir's own group.
      const left = await client.execJson<{ uid: number; gid: number }>('props /left');
      assertEquals([left.uid, left.gid], [2101, 2101]);

      const entries = await client.execJson<{ uid?: number; gid?: number }[]>('acl /granted');
      assertEquals(entries.map((entry) => entry.uid), [3000]);
    });

    await t.step("user-delete keeps the user's own group while someone else belongs to it", async () => {
      await cmd.shouldSucceed('user-create sharer --uid 2200');
      await cmd.shouldSucceed('group-add-member sharer alice');
      const deleted = await client.execJson<{ group?: { deleted: boolean } }>('user-delete sharer');
      assertEquals(deleted.group?.deleted, false);
      await cmd.shouldSucceed('group-exists sharer');
    });

    await t.step('user-delete refuses an heir that does not exist', async () => {
      await cmd.shouldSucceed('user-create orphan --uid 2300');
      await cmd.shouldFail('user-delete orphan --to nobody-here');
      await cmd.shouldSucceed('user-exists orphan');
      await cmd.shouldSucceed('user-delete orphan');
    });

    await t.step('group-delete hands what the group owned to another group and drops ACL entries naming it', async () => {
      await cmd.shouldSucceed('group-create crew --gid 7100');
      await cmd.shouldSucceed('group-create successors --gid 7101');
      await cmd.shouldSucceed('mknode -t directory -g 7100 /crew-owned');
      await cmd.shouldSucceed('acl -m g:crew:rx /granted');

      const deleted = await client.execJson<{ to: string; owned: number; acl: number }>('group-delete crew --to successors');
      assertEquals([deleted.to, deleted.acl], ['successors', 1]);
      assertEquals((await client.execJson<{ gid: number }>('props /crew-owned')).gid, 7101);
      assertEquals((await client.execJson<{ gid?: number }[]>('acl /granted')).some((entry) => entry.gid === 7100), false);

      // By default the administrators' group takes over, and it cannot itself be deleted.
      await cmd.shouldSucceed('group-create crew2 --gid 7102');
      await cmd.shouldSucceed('mknode -t directory -g 7102 /crew2-owned');
      await cmd.shouldSucceed('group-delete crew2');
      assertEquals((await client.execJson<{ gid: number }>('props /crew2-owned')).gid, 0);
      await cmd.shouldFail('group-delete admin');
    });

    await t.step('group-delete --force moves users whose primary group it is back to their own group', async () => {
      await cmd.shouldSucceed('group-create team --gid 7200');
      await cmd.shouldSucceed('user-set-primary-group alice team');
      await cmd.shouldFail('group-delete team');
      await cmd.shouldSucceed('group-delete team --force');
      assertEquals((await client.execJson<{ gid: number }>('user-info alice')).gid, 3000);
    });

    await t.step('a uid or gid cannot be handed out twice', async () => {
      // Ownership and every ACL entry name a numeric id, never the node, so a
      // second holder of one is indistinguishable to every access check.
      await cmd.shouldFail('user-create imposter --uid 3000');
      await cmd.shouldFail('group-create imposters --gid 7000');

      // The clash is the id, not the name — a fresh id still works.
      await cmd.shouldSucceed('user-create genuine --uid 3010');
      await cmd.shouldSucceed('group-create genuines --gid 7001');
    });

    await t.step("a new user's uid is never another group's gid", async () => {
      // The new user's own group takes the uid as its gid, and a session counts its primary gid
      // as a membership, so a uid that is another group's gid is refused.
      await cmd.shouldSucceed('group-create taken --gid 3002');
      await cmd.shouldFail('user-create squatter --uid 3002');

      // Picked automatically, the uid goes past every gid as well as every uid.
      await cmd.shouldSucceed('group-create taken-next --gid 9000');
      await cmd.shouldSucceed('user-create newcomer');
      const newcomer = await client.execJson<{ uid: number; gid: number }>('user-info newcomer');
      assertEquals([newcomer.uid, newcomer.gid], [9001, 9001]);
    });

    await t.step("a deleted account's or group's number is never given out again", async () => {
      // Nodes' birth uids, the audit trail and the access log go on naming a deleted account's uid,
      // and signed-in sessions a deleted group's gid.
      await cmd.shouldSucceed('user-create passing');
      const passing = await client.execJson<{ uid: number }>('user-info passing');
      await cmd.shouldSucceed('user-delete passing');
      await cmd.shouldSucceed('user-create arriving');
      assertEquals((await client.execJson<{ uid: number }>('user-info arriving')).uid, passing.uid + 1);

      await cmd.shouldSucceed('group-create disbanded');
      const disbanded = await client.execJson<{ gid: number }>('attrs /etc/groups/disbanded');
      await cmd.shouldSucceed('group-delete disbanded');
      await cmd.shouldSucceed('group-create founded');
      assertEquals((await client.execJson<{ gid: number }>('attrs /etc/groups/founded')).gid, disbanded.gid + 1);

      // A number given explicitly counts too, and so does a group's for the next account.
      await cmd.shouldSucceed('group-create fleeting --gid 9500');
      await cmd.shouldSucceed('group-delete fleeting');
      await cmd.shouldSucceed('user-create latecomer');
      assertEquals((await client.execJson<{ uid: number }>('user-info latecomer')).uid, 9501);
    });

    await t.step("a deleted account's name is kept for what it made, and its username is free", async () => {
      type Former = { uid: number; username: string; title?: string; personPath?: string };
      const formerUsers = async () => await client.execJson<Former[]>('user-list --former');

      await cmd.shouldSucceed("user-create greta --uid 3100 --title 'Greta Holm'");
      await cmd.shouldSucceed('user-passwd greta --new-password hunter2');
      await cmd.shouldSucceed('ln -s /archive/people/Greta_Holm /etc/users/greta/person');
      await cmd.shouldSucceed('mkdir -p /shared && chmod 777 /shared');
      const greta = await testCtx.server.createShellClient({ username: 'greta', password: 'hunter2' });
      try {
        assertEquals((await greta.exec('mkdir /shared/trip && comment add /shared/trip --body Hello')).success, true);
      } finally {
        greta.close();
      }
      await cmd.shouldSucceed('user-delete greta');

      const kept = { uid: 3100, username: 'greta', title: 'Greta Holm', personPath: '/archive/people/Greta_Holm' };
      assertEquals((await formerUsers()).find((user) => user.uid === 3100), kept);
      // No account: in no list, and nothing to sign in to or resolve.
      assertEquals((await client.execJson<{ uid: number }[]>('user-list')).some((user) => user.uid === 3100), false);
      await cmd.shouldFail('user-exists greta');

      const [comment] = await client.execJson<{ uid: number; author: string; authorName?: string; personPath?: string }[]>('comment list /shared/trip');
      assertEquals([comment.uid, comment.author, comment.authorName, comment.personPath], [3100, 'greta', kept.title, kept.personPath]);
      const audited = await client.execJson<{ uid: number; username?: string }[]>('audit /shared/trip --user greta');
      assertEquals([...new Set(audited.map((entry) => `${entry.uid} ${entry.username}`))], ['3100 greta']);

      // The username taken again is the new account's; the old uid keeps the old name.
      await cmd.shouldSucceed("user-create greta --title 'Greta Lind'");
      const [again] = await client.execJson<{ authorName?: string }[]>('comment list /shared/trip');
      assertEquals(again.authorName, 'Greta Holm');

      // An account that nothing names leaves no entry, and what the administrator writes is kept.
      const before = (await formerUsers()).length;
      await cmd.shouldSucceed('user-create unseen');
      await cmd.shouldSucceed('user-delete unseen --unused');
      assertEquals((await formerUsers()).length, before);
      await cmd.shouldSucceed("printf '3999:\\n  username: elsewhere\\n' >> /etc/former-users.yaml");
      assertEquals((await formerUsers()).find((user) => user.uid === 3999), { uid: 3999, username: 'elsewhere' });

      // A file that cannot be read stops the delete before it starts rather than losing the names in it.
      await cmd.shouldSucceed('user-create owner');
      await cmd.shouldSucceed('mkdir /shared/owned && chown owner /shared/owned');
      await cmd.shouldSucceed('cp /etc/former-users.yaml /shared/kept.yaml');
      await cmd.shouldSucceed("echo 'not a mapping' > /etc/former-users.yaml");
      await cmd.shouldFail('user-delete owner');
      await cmd.shouldSucceed('user-exists owner');
      await cmd.shouldSucceed('cat /shared/kept.yaml > /etc/former-users.yaml');
      await cmd.shouldSucceed('user-delete owner');
    });

    await t.step('user-rename changes the name and keeps everything that is theirs', async () => {
      await cmd.shouldSucceed('user-create vera --uid 3200');
      await cmd.shouldSucceed('user-passwd vera --new-password hunter2');
      await cmd.shouldSucceed('group-create sailors');
      await cmd.shouldSucceed('group-add-member sailors vera');
      await cmd.shouldSucceed('echo hi > /home/vera/note.txt && chown vera:vera /home/vera/note.txt');
      await cmd.shouldSucceed('ln -s /home/vera/note.txt /shared/veras-note');
      await cmd.shouldSucceed('config-set CFG_DEFAULT_ACCESS_OWNER vera');

      const vera = await testCtx.server.createShellClient({ username: 'vera', password: 'hunter2' });
      try {
        const renamed = await client.execJson<{ from: string; username: string; uid: number; settings: string[] }>('user-rename vera vera.lind');
        assertEquals([renamed.from, renamed.username, renamed.uid, renamed.settings], ['vera', 'vera.lind', 3200, ['CFG_DEFAULT_ACCESS_OWNER']]);
        // Their open sessions end: what they hold is the old home.
        assertEquals((await vera.exec('user-whoami')).success, false);
      } finally {
        vera.close();
      }

      await cmd.shouldFail('user-exists vera');
      await cmd.shouldFail('group-exists vera');
      assertEquals((await client.exec('cat /shared/veras-note')).data, 'hi\n');
      assertEquals((await client.execJson<{ uid: number }>('props /home/vera.lind/note.txt')).uid, 3200);
      assertEquals((await client.execJson<{ value: string }>('config-get CFG_DEFAULT_ACCESS_OWNER')).value, 'vera.lind');
      await cmd.shouldSucceed('config-unset CFG_DEFAULT_ACCESS_OWNER');
      // Made without a name of its own, it is shown by its username.
      const entry = (await client.execJson<{ username: string; title?: string }[]>('user-list')).find((user) => user.username === 'vera.lind');
      assertEquals(entry?.title, 'vera.lind');

      const again = await testCtx.server.createShellClient({ username: 'vera.lind', password: 'hunter2' });
      try {
        const groups = await again.execJson<{ groupname: string }[]>('user-groups vera.lind');
        assertEquals(groups.map((group) => group.groupname).filter((name) => name !== 'users').sort(), ['sailors', 'vera.lind']);
        assertEquals((await again.exec('echo $HOME')).data, '/home/vera.lind\n');
      } finally {
        again.close();
      }
    });

    await t.step('user-rename refuses a taken or malformed name and the built-in accounts', async () => {
      await cmd.shouldFailWith('user-rename vera.lind alice', "user 'alice' already exists");
      await cmd.shouldFailWith('user-rename vera.lind sailors', "group 'sailors' already exists");
      await cmd.shouldFailWith('user-rename vera.lind Vera', 'lower case');
      await cmd.shouldFailWith('user-rename admin root', 'built-in account');
      await cmd.shouldFail('user-rename nobody-here somebody');
      await cmd.shouldSucceed('user-exists vera.lind');
    });

    await t.step('group-rename takes its home, its members, settings and the modules kept to it along', async () => {
      await cmd.shouldSucceed('mkdir -p /groups && group-home sailors');
      await cmd.shouldSucceed('echo log > /groups/sailors/log.txt');
      await cmd.shouldSucceed('ln -s /groups/sailors/log.txt /shared/log');
      await cmd.shouldSucceed('config-set CFG_DEFAULT_USER_GROUPS users,sailors');
      await cmd.shouldSucceed('mkdir -p /etc/modules && echo sailors > /etc/modules/charts.groups');
      const { gid } = await client.execJson<{ gid: number }>('attrs /etc/groups/sailors');

      const renamed = await client.execJson<{ groupname: string; gid: number; settings: string[]; modules: string[] }>('group-rename sailors crew-two');
      assertEquals([renamed.groupname, renamed.gid, renamed.settings, renamed.modules], ['crew-two', gid, ['CFG_DEFAULT_USER_GROUPS'], ['charts']]);

      await cmd.shouldFail('group-exists sailors');
      assertEquals((await client.exec('cat /shared/log')).data, 'log\n');
      assertEquals((await client.exec('cat /etc/modules/charts.groups')).data, 'crew-two\n');
      assertEquals((await client.execJson<{ value: string }>('config-get CFG_DEFAULT_USER_GROUPS')).value, 'users,crew-two');
      await cmd.shouldSucceed('config-unset CFG_DEFAULT_USER_GROUPS');
      assertEquals((await client.execJson<{ username: string }[]>('group-members crew-two')).map((member) => member.username), ['vera.lind']);

      await cmd.shouldFailWith('group-rename vera.lind other', 'rename the user');
      await cmd.shouldFailWith('group-rename crew-two alice', 'already exists');
    });

    await t.step('a rename has every renamed-* command rewrite what its module keeps, passes on what it says, and warns of one that fails', async () => {
      await cmd.shouldSucceed('mkdir -p /opt/renamed && user-create otto && group-create oarsmen');
      const bodies = {
        'renamed-boats': 'test -e "/etc/$1s/$2" && exit 1; echo "$*" >> /shared/renamed.txt; echo "the oar of $2 is yours to paint" >&2',
        'renamed-oars': 'echo "no oars" >&2; exit 3',
      };
      for (const [name, body] of Object.entries(bodies)) {
        await cmd.shouldSucceed(`mkfile /opt/renamed/${name} && chmod 755 /opt/renamed/${name}`);
        const handle = await testCtx.context.vfs.open(ADMIN_ACCESS, `/opt/renamed/${name}`, { mode: 'w' });
        try {
          await handle.write(new TextEncoder().encode(`${body}\n`));
        } finally {
          await handle.close();
        }
      }
      const rename = async (line: string) =>
        await client.execJson<{ followed: string[]; warnings: string[] }>(`export PATH="$PATH:/opt/renamed"; ${line} 2> /shared/warned.txt`);

      // Everything is moved by the time they run, an account's own group before the account.
      const otto = await rename('user-rename otto otto.berg');
      assertEquals(otto.followed, ['boats']);
      assertStringIncludes(String((await client.exec('cat /shared/warned.txt')).data), "warning: what renamed-oars keeps still names 'otto': no oars");
      assertStringIncludes(String((await client.exec('cat /shared/warned.txt')).data), 'the oar of otto is yours to paint\n');
      assertEquals(otto.warnings.length, 4);
      assertEquals(otto.warnings[0], 'the oar of otto is yours to paint');
      assertEquals((await rename('group-rename oarsmen rowing-club')).followed, ['boats']);
      assertEquals((await client.exec('cat /shared/renamed.txt')).data, 'group otto otto.berg\nuser otto otto.berg\ngroup oarsmen rowing-club\n');
    });

    await t.step('0 is an id like any other, not a request to pick one', async () => {
      // The administrator holds 0, so `--uid 0` names that id rather than asking for the next free one.
      await cmd.shouldSucceed('group-create wheel --gid 0');
      const wheel = await client.execJson<{ gid: number }>('attrs /etc/groups/wheel');
      assertEquals(wheel.gid, 0);
      await cmd.shouldFail('user-create rootish --uid 0');

      await cmd.shouldFail('user-create malformed --uid abc');
      await cmd.shouldFail('user-create negative --uid -5');
      await cmd.shouldFail('group-create malformed --gid 1.5');
    });
  } finally {
    client.close();
    await testCtx.teardown();
  }
});
