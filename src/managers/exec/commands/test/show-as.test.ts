/**
 * Showing things as a group (`show-as`, EIN-2043): an access that reads only what the chosen group
 * alone may read and its account may too, and writes nothing. A command line run so lists, finds and
 * counts only that; a screen's page signed in so and a file ticket made so read only that; a device
 * written with `as=` is written as the account and handed the narrowed access; a whole sign-in shown
 * so (`show-as --session`) shows every page and terminal of it so until the password stops it. Run on the memory
 * store, and on PostgreSQL when EIN_TEST_PG is set.
 */

import { assert, assertEquals, assertFalse, assertRejects, assertThrows } from '@std/assert';
import { type Access, ADMIN_ACCESS, storedAccess } from '../../../../lib/access/mod.ts';
import type { LabelEntry, SessionHandover, SignInShownAs, Whoami } from '../../../../lib/api/mod.ts';
import { accessOfUser } from '../../../../lib/auth/member-gids.ts';
import { showAsGroup, showAsGroupNamed } from '../../../../lib/auth/show-as.ts';
import { PG_URL, pgTestContext } from '../../../../testing/gates.ts';
import { ShellClient, testCommands } from '../../../../testing/mod.ts';
import { SystemTestHarness, type SystemTestOptions } from '../../../../testing/system-test-harness.ts';
import type { SessionAttrs } from '../../../../vfs/types/session.ts';

const FAMILY = 7700;
const FRIENDS = 7701;
const USERS = 1002;

const scenario = (options: SystemTestOptions) => async (t: Deno.TestContext) => {
  const harness = new SystemTestHarness({ ssh: false, boot: true, ...options });
  const { vfs, baseUrl, devices } = await harness.start();
  const admin = await harness.createShellClient();
  const cmd = testCommands(admin);
  const shells: ShellClient[] = [];
  const signIn = async (username: string) => {
    const shell = await harness.createShellClient({ username, password: 'hunter2' });
    shells.push(shell);
    return shell;
  };
  const accessOf = (username: string): Promise<Access> => accessOfUser(vfs, ADMIN_ACCESS, username);
  const own = async (uid: number, gid: number, mode: number, ...paths: string[]) => {
    for (const path of paths) await vfs.update(ADMIN_ACCESS, path, { props: { uid, gid, mode } });
  };
  /** A picture of anna's at `path`, its group `gid`. */
  const picture = async (path: string, gid: number, mode = 0o750) => {
    await cmd.shouldSucceed(`echo ${path} > ${path}`);
    await vfs.update(ADMIN_ACCESS, path, { attrs: { mimetype: 'image/jpeg' } });
    await own((await accessOf('anna')).uid, gid, mode, path);
  };
  /** The names or paths a listing answers, sorted. */
  const listed = async (shell: ShellClient, command: string): Promise<string[]> =>
    (await shell.execJson<(string | { name?: string; path?: string })[]>(command)).map((each) => typeof each === 'string' ? each : each.path ?? each.name ?? '').sort();

  try {
    await t.step("setup: anna's albums, shared with the family, with friends, with every account and with no one", async () => {
      await cmd.shouldSucceed(`group-create family --gid ${FAMILY} && group-create friends --gid ${FRIENDS}`);
      for (const name of ['anna', 'bo']) {
        await cmd.shouldSucceed(`user-create ${name} && user-passwd ${name} --new-password hunter2 && group-add-member family ${name}`);
      }
      await cmd.shouldSucceed('group-add-member friends anna');
      await cmd.shouldSucceed('mkdir -p /share/summer /share/party /share/everyone /share/mine');
      const anna = await accessOf('anna');
      await own(anna.uid, FAMILY, 0o750, '/share/summer');
      await own(anna.uid, FRIENDS, 0o750, '/share/party');
      await own(anna.uid, USERS, 0o750, '/share/everyone');
      await own(anna.uid, anna.gid, 0o700, '/share/mine');
      await picture('/share/summer/beach.jpg', FAMILY);
      // Left in the family's album, but given to friends alone: what nobody remembered to keep out.
      await picture('/share/summer/forgotten.jpg', FRIENDS);
      await picture('/share/party/dance.jpg', FRIENDS);
      await picture('/share/everyone/view.jpg', USERS);
      await picture('/share/mine/note.jpg', anna.gid, 0o700);
    });

    await t.step('a line shown as a group lists and reads only what the group may read', async () => {
      const anna = await signIn('anna');
      assertEquals(await listed(anna, 'ls /share/summer'), ['beach.jpg', 'forgotten.jpg']);
      assertEquals(await listed(anna, 'show-as family ls /share/summer'), ['beach.jpg']);
      assertEquals(await listed(anna, 'show-as family find /share -type f'), ['/share/summer/beach.jpg']);
      // The friends' picture in the family's album is out of their reach: the album lets only the family in.
      assertEquals(await listed(anna, 'show-as friends find /share -type f'), ['/share/party/dance.jpg']);
      for (const path of ['/share/party/dance.jpg', '/share/everyone/view.jpg', '/share/mine/note.jpg', '/share/summer/forgotten.jpg']) {
        await testCommands(anna).shouldFail(`show-as family cat ${path}`);
      }
      assert((await anna.execString('show-as family cat /share/summer/beach.jpg')).includes('/share/summer/beach.jpg'));
      // It starts where the caller is, and what the group may not read there is refused.
      assertEquals(await listed(anna, "cd /share/summer && show-as family 'ls'"), ['beach.jpg']);
      await testCommands(anna).shouldFail("cd /share/mine && show-as family 'cat note.jpg'");
      // Its error output may go to /dev/null, which changes nothing.
      const quiet = await anna.exec("show-as family 'ls /share/mine 2>/dev/null; echo done'");
      assertEquals([quiet.success, quiet.error ?? ''], [true, '']);
    });

    await t.step('a folder the account may list but others only pass through lists what the group may read', async () => {
      await own(0, USERS, 0o771, '/share');
      try {
        const anna = await signIn('anna');
        assertEquals(await listed(anna, 'ls /share'), ['everyone', 'mine', 'party', 'summer']);
        assertEquals(await listed(anna, 'show-as family ls /share'), ['summer']);
        assertEquals(await listed(anna, 'show-as friends ls /share'), ['party']);
      } finally {
        await own(0, 0, 0o755, '/share');
      }
    });

    await t.step('what a query and a count find shown as a group is what the group may read', async () => {
      const anna = await accessOf('anna');
      const found = async (access: Access) =>
        (await vfs.query(access, { types: ['file'], where: [{ ref: 'mimetype', op: 'eq', value: 'image/jpeg' }], limit: 100 })).map((entry) => entry.absPath).sort();
      const all = ['/share/everyone/view.jpg', '/share/mine/note.jpg', '/share/party/dance.jpg', '/share/summer/beach.jpg', '/share/summer/forgotten.jpg'];
      assertEquals(await found(anna), all);
      assertEquals(await found(showAsGroup(anna, FAMILY)), ['/share/summer/beach.jpg']);
      assertEquals(await found(showAsGroup(anna, FRIENDS)), ['/share/party/dance.jpg']);
      // The same account's answers are kept apart for each group it shows things as.
      assertEquals(await found(anna), all);
      const annaShell = await signIn('anna');
      await testCommands(annaShell).shouldSucceed('label add /share/summer/beach.jpg sailboat && label add /share/summer/forgotten.jpg sailboat');
      assertEquals(await annaShell.execJson<LabelEntry[]>('label list'), [{ label: 'sailboat', count: 2 }]);
      assertEquals(await annaShell.execJson<LabelEntry[]>('show-as family label list'), [{ label: 'sailboat', count: 1 }]);
    });

    await t.step('a line shown as a group writes nothing, not even what the account owns', async () => {
      const anna = testCommands(await signIn('anna'));
      // The refusal says why, so a page can say it rather than a missing permission.
      await anna.shouldFail('show-as family "echo new > /share/summer/new.jpg"');
      await anna.shouldFailWith('show-as family mkdir /share/summer/more', 'shown as a group, which changes nothing');
      await anna.shouldFailWith('show-as family rm /share/summer/beach.jpg', 'shown as a group, which changes nothing');
      assert(await vfs.exists(ADMIN_ACCESS, '/share/summer/beach.jpg'));
      assertFalse(await vfs.exists(ADMIN_ACCESS, '/share/summer/new.jpg'));
    });

    await t.step('only a group of the caller is shown as, and not the administrators', async () => {
      const anna = testCommands(await signIn('anna'));
      await anna.shouldFailWith('show-as admin ls /', "'admin' sees everything");
      await anna.shouldFailWith('show-as nobody-here ls /', "no group 'nobody-here'");
      await testCommands(await signIn('bo')).shouldFailWith('show-as friends ls /', "not in the group 'friends'");
      await anna.shouldFailWith("show-as family 'show-as friends ls /'", 'already shows things as another group');
    });

    await t.step('a screen given a page or a file shown as a group reads only what the group may read', async () => {
      const family = showAsGroup(await accessOf('anna'), FAMILY);
      await assertRejects(() => devices.fileTicket(family, '/share/summer/forgotten.jpg'));
      const ticket = await devices.fileTicket(family, '/share/summer/beach.jpg');
      assertEquals(devices.fileTicketAccess(ticket, '/share/summer/beach.jpg')?.showAs, FAMILY);

      const page = devices.pageSignIn(family, '/');
      const res = await fetch(`${baseUrl}${page}`, { redirect: 'manual' });
      await res.body?.cancel();
      assertEquals(res.status, 303);
      const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
      const sessions = await vfs.children<SessionAttrs>(ADMIN_ACCESS, '/var/sessions');
      assertEquals(sessions.map((entry) => storedAccess(entry.node.attrs.access)).find((access) => access.link?.id === 'page')?.showAs, FAMILY);
      const status = async (path: string) => {
        const got = await fetch(`${baseUrl}/file${path}`, { headers: { cookie } });
        await got.body?.cancel();
        return got.status;
      };
      assertEquals(await status('/share/summer/beach.jpg'), 200);
      for (const path of ['/share/summer/forgotten.jpg', '/share/everyone/view.jpg', '/share/mine/note.jpg']) assertFalse((await status(path)) === 200, path);
      await devices.endPageSignIn(page);
    });

    await t.step('the administrator gives a screen what a group may read, and nothing as itself', async () => {
      const root = await accessOf('admin');
      assertEquals(root.uid, ADMIN_ACCESS.uid);
      // The administrator shows things as a group it is not in; a member of its group only as one of its own.
      await cmd.shouldSucceed('group-add-member admin bo');
      assertEquals(await listed(admin, 'show-as family ls /share/summer'), ['beach.jpg']);
      await testCommands(await signIn('bo')).shouldFailWith('show-as friends ls /', "not in the group 'friends'");
      try {
        await assertRejects(() => devices.fileTicket(root, '/share/summer/beach.jpg'), Error, 'never given to a device as the administrator');
        assertThrows(() => devices.pageSignIn(root, '/'), Error, 'never shown as the administrator');
        // The album lies in a folder members list and others only pass through, as the archive's albums do.
        await own(0, USERS, 0o771, '/share');
        for (const username of ['admin', 'bo']) {
          const family = await showAsGroupNamed(vfs, await accessOf(username), 'family');
          const ticket = await devices.fileTicket(family, '/share/summer/beach.jpg');
          const reader = devices.fileTicketAccess(ticket, '/share/summer/beach.jpg');
          assertEquals([reader?.showAs, reader?.uid === ADMIN_ACCESS.uid, reader?.gids.includes(ADMIN_ACCESS.gid)], [FAMILY, false, false]);
          for (const path of ['/share/summer/forgotten.jpg', '/share/mine/note.jpg']) await assertRejects(() => devices.fileTicket(family, path));

          const page = devices.pageSignIn(family, '/');
          const res = await fetch(`${baseUrl}${page}`, { redirect: 'manual' });
          await res.body?.cancel();
          assertEquals(res.status, 303);
          const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
          const status = async (path: string) => {
            const got = await fetch(`${baseUrl}/file${path}`, { headers: { cookie } });
            await got.body?.cancel();
            return got.status;
          };
          assertEquals(await status('/share/summer/beach.jpg'), 200, username);
          for (const path of ['/share/summer/forgotten.jpg', '/share/everyone/view.jpg', '/share/mine/note.jpg']) assertFalse((await status(path)) === 200, path);
          const shell = await ShellClient.connect(baseUrl, cookie);
          shells.push(shell);
          assertEquals(await listed(shell, 'ls /share'), ['summer']);
          assertEquals(await listed(shell, 'find /share/summer -type f'), ['/share/summer/beach.jpg']);
          assertEquals((await shell.execJson<Whoami>('user-whoami')).admin, false);
          await testCommands(shell).shouldFail('echo new > /share/summer/new.jpg');
          await devices.endPageSignIn(page);
        }
      } finally {
        await own(0, 0, 0o755, '/share');
        await cmd.shouldSucceed('group-remove-member admin bo');
      }
    });

    await t.step("a device's show written with as= is written as the account and given what the group may see", async () => {
      const given: Access[] = [];
      const unregister = devices.registerDriver('screen', {
        description: 'a screen for the test',
        async write(command) {
          given.push(command.access);
          return { message: 'showing it' };
        },
      });
      try {
        const anna = await accessOf('anna');
        await devices.ensureDevice(ADMIN_ACCESS, 'hall-tv', { label: 'Hall TV', driver: 'screen', class: 'media' });
        await devices.ensureEndpoint(ADMIN_ACCESS, 'hall-tv', 'show', 'control', { label: 'Show', schema: { type: 'text', lines: true } });
        // Only anna operates it: the family alone does not even reach it.
        await own(anna.uid, anna.gid, 0o700, '/dev/hall-tv', '/dev/hall-tv/show');
        const { cookie } = await harness.createHttpSession({ ...anna, sid: crypto.randomUUID() });
        const show = async (query: string) => {
          const res = await fetch(`${baseUrl}/file/dev/hall-tv/show${query}`, { method: 'POST', body: '/share/summer\n', headers: { cookie } });
          return { status: res.status, text: await res.text() };
        };
        assertEquals((await show('?as=family')).status, 200);
        assertEquals(given.at(-1)?.showAs, FAMILY);
        assertEquals(given.at(-1)?.uid, anna.uid);
        const control = await vfs.get<{ requested?: { by: string } }>(ADMIN_ACCESS, '/dev/hall-tv/show');
        assertEquals(control.attrs.requested?.by, 'anna');
        assertEquals((await show('')).status, 200);
        assertEquals(given.at(-1)?.showAs, undefined);
        // The same from the terminal: the line writes the show as anna, and the screen is given the family's view.
        const shell = await signIn('anna');
        await shell.execString("show-as family 'echo /share/summer > /dev/hall-tv/show'");
        assertEquals([given.at(-1)?.showAs, given.at(-1)?.uid], [FAMILY, anna.uid]);
        await testCommands(shell).shouldFail("show-as family 'echo note > /share/mine/note.jpg'");
        assertEquals(await show('?as=admin'), { status: 400, text: "'admin' sees everything: show things as one of your other groups" });
      } finally {
        unregister();
      }
    });

    await t.step('a sign-in shown as a group shows every page and terminal of it so, until the password stops it', async () => {
      const anna = await accessOf('anna');
      await cmd.shouldSucceed('group-create helpers --gid 7710 && group-add-member helpers anna && group-set-role helpers anna admin');
      const { cookie, sessionPath } = await harness.createHttpSession({ ...anna, gids: [...anna.gids, 7710], adminGids: [7710], sid: crypto.randomUUID() });
      const page = await ShellClient.connect(baseUrl, cookie);
      const terminal = await ShellClient.connect(baseUrl, cookie);
      shells.push(page, terminal);
      const before = (await vfs.get<SessionAttrs>(ADMIN_ACCESS, sessionPath)).attrs.secret;

      assertEquals(await page.execJson<SignInShownAs>('show-as --session'), { showAs: null });
      const shown = await page.execJson<SignInShownAs & SessionHandover>('show-as --session family');
      assertEquals(shown.showAs, { groupname: 'family', gid: FAMILY });
      const after = await vfs.get<SessionAttrs>(ADMIN_ACCESS, sessionPath);
      assert(after.attrs.secret !== before && after.attrs.handover?.token === shown.handover);
      const stored = storedAccess(after.attrs.access);
      assertEquals([stored.showAs, stored.adminGids], [FAMILY, undefined]);

      // Every shell of the session reads as the family, and writes nothing.
      for (const shell of [page, terminal]) assertEquals(await listed(shell, 'find /share -type f'), ['/share/summer/beach.jpg']);
      const whoami = await terminal.execJson<Whoami>('user-whoami');
      assertEquals([whoami.showAs?.groupname, whoami.adminGids, whoami.mayElevate], ['family', [], false]);
      await testCommands(terminal).shouldFail('echo new > /share/summer/new.jpg');
      await testCommands(terminal).shouldFailWith('mkdir /share/summer/more', 'show-as --off --session');
      // The navigation leaves out what writes (`writes`): the Create menu among it.
      const nav = await page.execJson<{ topbar: { id: string }[] }>('ui-nav');
      assertFalse(nav.topbar.some((entry) => entry.id === 'ui.create'));
      await testCommands(terminal).shouldFailWith('show-as friends ls /', 'already shows things as another group');
      await testCommands(terminal).shouldFailWith('hidden on --session --password=hunter2', 'shows things as a group');
      // A line shown as the same group runs as it is.
      assertEquals(await listed(terminal, 'show-as family ls /share/summer'), ['beach.jpg']);

      // Stopping asks for the password, as signing in does; a wrong one changes nothing.
      await testCommands(page).shouldFailWith('show-as --off --session --password=wrong', 'authentication failed');
      assertEquals(storedAccess((await vfs.get<SessionAttrs>(ADMIN_ACCESS, sessionPath)).attrs.access).showAs, FAMILY);
      const back = await page.execJson<SignInShownAs & SessionHandover>('show-as --off --session --password=-', { stdin: 'hunter2' });
      assertEquals(back.showAs, null);
      assert(back.handover);
      const restored = storedAccess((await vfs.get<SessionAttrs>(ADMIN_ACCESS, sessionPath)).attrs.access);
      // The admin role in a group comes back as the group has it now.
      assertEquals([restored.showAs, restored.adminGids], [undefined, [7710]]);
      for (const shell of [page, terminal]) assertEquals((await listed(shell, 'find /share -type f')).length, 5);
      const log = await admin.execJson<{ event: string }[]>('access-log --event show-as --event show-as-stop --event show-as-stop-failed');
      assertEquals(log.slice(0, 3).map((entry) => entry.event), ['show-as-stop', 'show-as-stop-failed', 'show-as']);
    });
  } finally {
    for (const shell of shells) shell.close();
    admin.close();
    await harness.stop();
  }
};

Deno.test({ name: 'show-as: memory store', sanitizeResources: false, sanitizeOps: false }, scenario({}));

Deno.test({ name: 'show-as: PostgreSQL', ignore: !PG_URL, sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const pg = pgTestContext();
  try {
    await scenario({ pg: { pool: pg.pool, prefix: pg.prefix } })(t);
  } finally {
    await pg.teardown();
  }
});
