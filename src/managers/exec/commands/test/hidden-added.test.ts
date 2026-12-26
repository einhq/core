/**
 * What is put into a hidden folder is hidden itself (EIN-2191): made there, moved there with what it
 * holds, or copied there, by whoever does it. It is found as hidden, and stays hidden when it is
 * moved out. Showing the folder again shows it too and says how many files that is, but for one that
 * someone else owns or that has its own access. A hard link is another name and hides nothing. What
 * an earlier release left without the mark `hidden-repair` hides. Run on the memory store, with the
 * store at the root and mounted there, and on PostgreSQL when EIN_TEST_PG is set.
 */

import { assertEquals, assertFalse, assertMatch } from '@std/assert';
import { dirname } from '@std/path';
import { type Access, ADMIN_ACCESS } from '../../../../lib/access/mod.ts';
import type { AccessInfo, AccessSetResult, HiddenRepair, SearchResponse } from '../../../../lib/api/mod.ts';
import { accessOfUser } from '../../../../lib/auth/member-gids.ts';
import { isHiddenMode } from '../../../../lib/mode/mod.ts';
import { TAGS_ROOT } from '../../../../lib/paths.ts';
import { PG_URL, pgTestContext } from '../../../../testing/gates.ts';
import { captureTime, createTestContext, ShellClient, testCommands } from '../../../../testing/mod.ts';
import type { SystemTestOptions } from '../../../../testing/system-test-harness.ts';

const FAMILY = 7700;

const scenario = (options: SystemTestOptions) => async (t: Deno.TestContext) => {
  const testCtx = createTestContext({ boot: true, ...options });
  const { vfs } = await testCtx.setup();
  const admin = await testCtx.server.createShellClient();
  const cmd = testCommands(admin);
  const shells: ShellClient[] = [];
  /** A sign-in of `username`, showing hidden things. */
  const signIn = async (username: string) => {
    const shell = await testCtx.server.createShellClient({ username, password: 'hunter2' });
    shells.push(shell);
    await testCommands(shell).shouldSucceed('hidden on --password=hunter2');
    return shell;
  };
  const accessOf = (username: string): Promise<Access> => accessOfUser(vfs, ADMIN_ACCESS, username);
  const isHidden = async (path: string) => isHiddenMode((await vfs.get(ADMIN_ACCESS, path, { readlink: true })).props.mode);
  const hiddenOf = async (...paths: string[]) => Object.fromEntries(await Promise.all(paths.map(async (path) => [path, await isHidden(path)])));
  const all = (paths: string[], value: boolean) => Object.fromEntries(paths.map((path) => [path, value]));
  /** A photo of `username`'s, shared with the family. */
  const photo = async (path: string, username = 'anna') => {
    await cmd.shouldSucceed(`echo ${path} > ${path} && chown ${username}:family ${path} && chmod 0770 ${path}`);
    await vfs.update(ADMIN_ACCESS, path, { attrs: { mimetype: 'image/jpeg', ...captureTime('2001-05-01T10:00:00') } });
  };
  const folder = async (path: string) => await cmd.shouldSucceed(`mkdir ${path} && chown anna:family ${path} && chmod 0770 ${path}`);
  /** Removed as the system, which sees hidden things. */
  const remove = async (...paths: string[]) => {
    for (const path of paths) await vfs.unlink(ADMIN_ACCESS, path, dirname(path), { recursive: true });
  };
  const found = async (shell: ShellClient, within: string) =>
    (await shell.execJson<SearchResponse>(`search --hidden --within ${within}`)).results.map((hit) => hit.path).sort();

  try {
    let anna: ShellClient;
    let bo: ShellClient;

    await t.step('setup: a hidden album with one photo, and a folder in sight', async () => {
      await cmd.shouldSucceed(`group-create family --gid ${FAMILY}`);
      for (const name of ['anna', 'bo']) {
        await cmd.shouldSucceed(`user-create ${name} && user-passwd ${name} --new-password hunter2 && group-add-member family ${name}`);
      }
      await cmd.shouldSucceed('mkdir -p /share && chmod 0755 /share');
      await folder('/share/album');
      await folder('/share/open');
      await photo('/share/album/first.jpg');
      anna = await signIn('anna');
      bo = await signIn('bo');
      await testCommands(anna).shouldSucceed('access-set /share/album --hide');
    });

    await t.step('what is made in it is hidden, whoever makes it and whatever mode it is given', async () => {
      await testCommands(bo).shouldSucceed('echo pier > /share/album/pier.jpg');
      await vfs.createTree(ADMIN_ACCESS, '/share/album', [{
        type: 'directory',
        name: 'more',
        props: { mode: 0o755 },
        children: [{ type: 'file', name: 'a.jpg', props: { mode: 0o644 } }],
      }]);
      const made = ['/share/album/pier.jpg', '/share/album/more', '/share/album/more/a.jpg'];
      assertEquals(await hiddenOf(...made), all(made, true));
      const { props } = await vfs.get(ADMIN_ACCESS, '/share/album/pier.jpg');
      assertEquals(props.uid, (await accessOf('bo')).uid);
      await remove('/share/album/more', '/share/album/pier.jpg');
    });

    await t.step('what is moved into it is hidden with what it holds, and so are the links to it', async () => {
      await photo('/share/open/beach.jpg');
      await photo('/share/open/one.jpg');
      await folder('/share/open/trip');
      await photo('/share/open/trip/sail.jpg');
      await testCommands(anna).shouldSucceed('label add /share/open/trip/sail.jpg harbour && label add /share/open/beach.jpg harbour');
      const listed = async () => (await vfs.children(await accessOf('bo'), `${TAGS_ROOT}/harbour`)).map((entry) => entry.name).sort();
      assertEquals(await listed(), ['beach.jpg', 'sail.jpg']);

      // One by one as a client renames, and several at once as `mv` does.
      await vfs.rename({ ...await accessOf('bo'), seesHidden: true }, '/share/open', 'one.jpg', '/share/album', 'one.jpg');
      await testCommands(bo).shouldSucceed('mv /share/open/beach.jpg /share/open/trip /share/album/');
      const moved = ['/share/album/one.jpg', '/share/album/beach.jpg', '/share/album/trip', '/share/album/trip/sail.jpg'];
      assertEquals(await hiddenOf(...moved), all(moved, true));
      assertEquals(await listed(), []);
      assertEquals(await found(anna, '/share/album'), ['/share/album/beach.jpg', '/share/album/first.jpg', '/share/album/one.jpg', '/share/album/trip/sail.jpg']);
    });

    await t.step('what is copied into it is hidden', async () => {
      await folder('/share/open/copy');
      await photo('/share/open/copy/c.jpg');
      await testCommands(anna).shouldSucceed('cp -r /share/open/copy /share/album/');
      const copied = ['/share/album/copy', '/share/album/copy/c.jpg'];
      assertEquals(await hiddenOf(...copied, '/share/open/copy/c.jpg'), { ...all(copied, true), '/share/open/copy/c.jpg': false });
      await remove('/share/album/copy', '/share/open/copy');
    });

    await t.step('moved out, it stays hidden until its owner shows it', async () => {
      await testCommands(anna).shouldSucceed('mv /share/album/beach.jpg /share/album/trip /share/open/');
      const moved = ['/share/open/beach.jpg', '/share/open/trip', '/share/open/trip/sail.jpg'];
      assertEquals(await hiddenOf(...moved), all(moved, true));
      assertEquals((await vfs.children(await accessOf('anna'), '/share/open')).map((entry) => entry.name), []);
      const shown = await anna.execJson<AccessSetResult>('access-set /share/open/beach.jpg /share/open/trip --unhide');
      assertEquals([shown.unhidden, shown.stillHidden], [2, 0]);
      assertEquals(await hiddenOf(...moved), all(moved, false));
      await testCommands(anna).shouldSucceed('mv /share/open/beach.jpg /share/open/trip /share/album/');
    });

    await t.step("someone else's comment on a photo is not hidden by itself, so showing the photo shows it", async () => {
      await photo('/share/open/said.jpg');
      await testCommands(bo).shouldSucceed('comment add /share/open/said.jpg --body before');
      await testCommands(anna).shouldSucceed('mv /share/open/said.jpg /share/album/');
      await testCommands(bo).shouldSucceed('comment add /share/album/said.jpg --body after');
      await testCommands(anna).shouldSucceed('mv /share/album/said.jpg /share/open/ && access-set /share/open/said.jpg --unhide');
      const comments = await vfs.children(await accessOf('anna'), '/share/open/said.jpg/comments');
      assertEquals(comments.length, 2);
      await vfs.unlink(await accessOf('anna'), '/share/open/said.jpg', '/share/open', { recursive: true });
    });

    await t.step('a hard link in it hides nothing elsewhere, and a softlink is not hidden with the folder', async () => {
      await photo('/share/open/kept.jpg');
      await testCommands(anna).shouldSucceed('ln /share/open/kept.jpg /share/album/kept.jpg && ln -s /share/open/kept.jpg /share/album/link.jpg');
      await testCommands(anna).shouldSucceed('ln /share/open/kept.jpg /share/open/again.jpg && mv /share/open/again.jpg /share/album/again.jpg');
      assertEquals(await hiddenOf('/share/open/kept.jpg', '/share/album/link.jpg'), { '/share/open/kept.jpg': false, '/share/album/link.jpg': false });
      await testCommands(anna).shouldSucceed('rm /share/album/kept.jpg /share/album/again.jpg');
      await testCommands(anna).shouldSucceed('access-set /share/album --hide');
      assertFalse(await isHidden('/share/album/link.jpg'));
      // As a release that hid the links of a folder with it left them.
      await vfs.update(ADMIN_ACCESS, '/share/album/link.jpg', { readlink: true, props: { mode: 0o10777 } });
    });

    await t.step('showing the folder again shows what was added too, and says how many files show and how many do not', async () => {
      await photo('/share/open/bos.jpg', 'bo');
      await photo('/share/open/own.jpg');
      await testCommands(bo).shouldSucceed('mv /share/open/bos.jpg /share/album/');
      await testCommands(anna).shouldSucceed('access-set /share/open/own.jpg --pin && mv /share/open/own.jpg /share/album/');
      await vfs.createTree(ADMIN_ACCESS, '/share/album/first.jpg', [{ type: 'file', name: 'thumb.webp' }]);
      await folder('/share/open/apart');
      await photo('/share/open/apart/x.jpg');
      await testCommands(anna).shouldSucceed('access-set /share/open/apart --pin && mv /share/open/apart /share/album/');
      const shows = ['first.jpg', 'one.jpg', 'beach.jpg', 'trip/sail.jpg', 'link.jpg', 'first.jpg/thumb.webp'].map((name) => `/share/album/${name}`);
      const stays = ['/share/album/bos.jpg', '/share/album/own.jpg', '/share/album/apart/x.jpg'];

      assertEquals((await anna.execJson<AccessInfo>('access-info /share/album')).hiddenInside, { shows: 4, stays: 3 });
      const shown = await anna.execJson<AccessSetResult>('access-set /share/album --unhide');
      assertEquals([shown.unhidden, shown.stillHidden, shown.failed], [4, 3, 0]);
      assertEquals(await hiddenOf('/share/album', ...shows, ...stays), { ...all(['/share/album', ...shows], false), ...all(stays, true) });
      assertEquals((await anna.execJson<AccessInfo>('access-info /share/album')).hiddenInside, undefined);

      const text = await anna.exec('access-set /share/album/own.jpg --unhide', { json: false });
      assertMatch(String(text.data), /files shown again 1, still hidden 0/);
      await testCommands(bo).shouldSucceed('access-set /share/album/bos.jpg --unhide');
    });

    await t.step('hidden-repair hides what an earlier release left in a hidden folder without the mark', async () => {
      await folder('/share/old');
      await folder('/share/old/sub');
      await photo('/share/old/sub/late.jpg');
      await photo('/share/old/late.jpg', 'bo');
      await cmd.shouldSucceed('ln /share/open/kept.jpg /share/old/kept.jpg && ln -s /share/open/kept.jpg /share/old/link.jpg');
      await testCommands(anna).shouldSucceed('access-set /share/old --hide --no-recursive');
      const late = ['/share/old/sub', '/share/old/sub/late.jpg', '/share/old/late.jpg'];

      const dry = await admin.execJson<HiddenRepair>('hidden-repair');
      assertEquals([dry.hidden, dry.files, dry.failed, dry.complete], [3, 2, 0, true]);
      assertEquals(await hiddenOf(...late), all(late, false));
      const done = await admin.execJson<HiddenRepair>('hidden-repair --apply');
      assertEquals([done.hidden, done.files, done.failed], [3, 2, 0]);
      assertEquals(await hiddenOf(...late, '/share/old/kept.jpg', '/share/old/link.jpg'), { ...all(late, true), '/share/old/kept.jpg': false, '/share/old/link.jpg': false });
      assertEquals((await admin.execJson<HiddenRepair>('hidden-repair --apply')).hidden, 0);
    });
  } finally {
    for (const shell of shells) shell.close();
    admin.close();
    await testCtx.teardown();
  }
};

for (const rootMount of [false, true]) {
  Deno.test({ name: `added to a hidden folder: memory store${rootMount ? ', mounted' : ''}`, sanitizeResources: false, sanitizeOps: false }, scenario({ rootMount }));
}

Deno.test({ name: 'added to a hidden folder: PostgreSQL', ignore: !PG_URL, sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const pg = pgTestContext();
  try {
    await scenario({ pg: { pool: pg.pool, prefix: pg.prefix } })(t);
  } finally {
    await pg.teardown();
  }
});
