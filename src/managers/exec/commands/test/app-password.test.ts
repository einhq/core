/**
 * App passwords by command: whoever they are for makes, lists and takes them back, an administrator
 * sees and takes back another's, and the password is shown once. And letting an app in that waits
 * at `/connect/<token>`: who may, what it is told, and the folder a phone's photos get.
 */

import { assert, assertEquals, assertMatch, assertStringIncludes } from '@std/assert';
import { ADMIN_ACCESS } from '../../../../lib/access/mod.ts';
import type { AppPassword, AppSignIn } from '../../../../lib/api/users.ts';
import { appSignIns } from '../../../../lib/auth/app-sign-ins.ts';
import { createTestContext, type ShellClient, testCommands } from '../../../../testing/mod.ts';

const testCtx = createTestContext({ boot: true });

const ANDROID = 'Mozilla/5.0 (Android) Nextcloud-android/33.0.0';

Deno.test({ name: 'app passwords', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const { vfs } = await testCtx.setup();
  const admin = await testCtx.server.createShellClient();
  const cmd = testCommands(admin);
  await cmd.shouldSucceed('user-create anna --title "Anna Andersson"');
  await cmd.shouldSucceed('user-passwd anna --new-password=anna-secret');
  await cmd.shouldSucceed('user-create bo');
  await cmd.shouldSucceed('user-passwd bo --new-password=bo-secret');
  const clients: ShellClient[] = [admin];
  const signIn = async (username: string): Promise<ShellClient> => {
    const client = await testCtx.server.createShellClient({ username, password: `${username}-secret` });
    clients.push(client);
    return client;
  };
  const anna = await signIn('anna');
  const bo = await signIn('bo');
  const failing = async (client: ShellClient, line: string, why: string) => {
    const result = await client.exec(line);
    assertEquals([line, result.success], [line, false]);
    assertStringIncludes(JSON.stringify(result), why);
  };

  try {
    await t.step('one is made for an app, shown once and kept as its hash', async () => {
      assertEquals(await anna.execJson<AppPassword[]>('app-password'), []);
      const made = await anna.execJson<AppPassword>("app-password --new ' FolderSync\\n '");
      assertMatch(made.password!, /^[0-9A-Z]{26}\.[A-Za-z0-9]{22}$/);
      assertEquals([made.username, made.password!.split('.')[0]], ['anna', made.id]);
      const listed = await anna.execJson<AppPassword[]>('app-password');
      assertEquals(listed.map(({ id, password }) => [id, password]), [[made.id, undefined]]);
      const node = await vfs.get(ADMIN_ACCESS, `/etc/users/anna/.apps/${made.id}`);
      assertEquals(JSON.stringify(node.attrs).includes(made.password!), false);
      await failing(anna, `cat /etc/users/anna/.apps/${made.id}`, '');
      await failing(anna, "app-password --new ''", 'what the app or phone is called');
    });

    await t.step("nobody else sees or takes back an account's but an administrator, who makes none for it", async () => {
      const [{ id }] = await anna.execJson<AppPassword[]>('app-password');
      await failing(bo, 'app-password --user anna', 'only an administrator');
      await failing(bo, `app-password --remove ${id}`, 'bo has no app password');
      await failing(admin, 'app-password --user anna --new Phone', 'whoever it is for');
      await failing(admin, 'app-password', 'sign in as yourself');
      await failing(admin, 'app-password --user nobody', 'no such account');
      assertEquals((await admin.execJson<AppPassword[]>('app-password --user anna')).length, 1);
      assertEquals(await admin.execJson<AppPassword[]>(`app-password --user anna --remove ${id}`), []);
      await failing(anna, `app-password --remove ${id}`, 'has no app password');
      await failing(anna, 'app-password --remove ../../bo', 'has no app password');
    });

    await t.step('an app that waits is let in by whoever is signed in, once', async () => {
      const waiting = appSignIns.begin(ANDROID, '192.0.2.7')!;
      const asked = await anna.execJson<AppSignIn>(`app-sign-in ${waiting.token}`);
      assertEquals([asked.username, asked.app, asked.kind, asked.from, asked.elsewhere, asked.allowed], [
        'anna',
        'Nextcloud for Android',
        'android',
        '192.0.2.7',
        true,
        false,
      ]);
      await failing(anna, `app-sign-in ${waiting.token} --allow ''`, 'what the phone is called');
      await failing(anna, `app-sign-in ${waiting.poll}`, 'start again in the app');
      await failing(admin, `app-sign-in ${waiting.token} --allow Phone`, 'sign in as yourself');
      assertEquals((await anna.execJson<AppSignIn>(`app-sign-in ${waiting.token} --allow 'Pixel 9'`)).allowed, true);
      await failing(bo, `app-sign-in ${waiting.token} --allow Mine`, 'let in already');
      assertEquals(appSignIns.take(waiting.poll), { username: 'anna', uid: (await vfs.get(ADMIN_ACCESS, '/etc/users/anna')).attrs.uid as number, label: 'Pixel 9' });
    });

    await t.step('refused, the app waits for nothing; the guest answers none', async () => {
      const waiting = appSignIns.begin(ANDROID)!;
      const visitor = await testCtx.server.createShellClient({ login: false });
      clients.push(visitor);
      assertEquals((await visitor.exec(`app-sign-in ${waiting.token}`)).success, false);
      assertEquals((await visitor.exec('app-password --new Phone')).success, false);
      assertEquals((await anna.execJson<AppSignIn>(`app-sign-in ${waiting.token} --refuse`)).allowed, false);
      await failing(anna, `app-sign-in ${waiting.token} --allow Phone`, 'start again in the app');
    });

    await t.step("Nextcloud's program for computers is told that it cannot sync yet", async () => {
      const waiting = appSignIns.begin('Mozilla/5.0 (Linux) mirall/3.15.0')!;
      assertEquals((await anna.execJson<AppSignIn>(`app-sign-in ${waiting.token}`)).kind, 'desktop');
      await failing(anna, `app-sign-in ${waiting.token} --allow Laptop`, 'cannot keep a folder in sync');
    });

    await t.step("a phone's photos go where the command CFG_PHONE_UPLOADS names says, asked as its person", async () => {
      await cmd.shouldSucceed('mkdir -p /opt/bin && mkfile /opt/bin/phone-folder && chmod 755 /opt/bin/phone-folder');
      const handle = await vfs.open(ADMIN_ACCESS, '/opt/bin/phone-folder', { mode: 'w' });
      await handle.write(
        new TextEncoder().encode(`[ "$1" = Broken ] && { echo 'no room' >&2; exit 3; }\necho "{\\"path\\":\\"/home/$USER/phones\\",\\"label\\":\\"$1\\"}"\n`),
      );
      await handle.close();
      await cmd.shouldSucceed(`mkdir -p /etc/config.d && echo "export CFG_PHONE_UPLOADS='/opt/bin/phone-folder'" > /etc/config.d/fake`);

      const waiting = appSignIns.begin(ANDROID)!;
      await failing(anna, `app-sign-in ${waiting.token} --allow Broken`, 'no room');
      const answer = await anna.execJson<AppSignIn>(`app-sign-in ${waiting.token} --allow "Anna's phone"`);
      assertEquals([answer.allowed, answer.uploads], [true, { path: '/home/anna/phones', label: "Anna's phone" }]);
      assertEquals(appSignIns.take(waiting.poll)?.uploads, { path: '/home/anna/phones', label: "Anna's phone", names: ['InstantUpload', 'AutoUpload'] });

      // What is no phone's app has no folder of its own to send elsewhere.
      const other = appSignIns.begin('curl/8')!;
      assertEquals((await anna.execJson<AppSignIn>(`app-sign-in ${other.token} --allow Script`)).uploads, undefined);
    });

    await t.step('deleting an account takes its app passwords with it', async () => {
      await bo.execJson<AppPassword>('app-password --new Tablet');
      assert(await vfs.exists(ADMIN_ACCESS, '/etc/users/bo/.apps'));
      await cmd.shouldSucceed('user-delete bo');
      assertEquals(await vfs.exists(ADMIN_ACCESS, '/etc/users/bo'), false);
    });
  } finally {
    for (const client of clients) client.close();
    await testCtx.teardown();
  }
});
