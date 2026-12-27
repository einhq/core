/**
 * Who reads a comment (EIN-2468): whoever reads what it is on, by a share link too, and nobody else,
 * whoever has opened another link and knows its path among them. `comments-repair` closes those an
 * earlier release left open, and lets in whoever read them through their folder. No link opens those on
 * what keeps what is said of it from visitors, a document (EIN-2472). Run on the memory
 * store, and on PostgreSQL when EIN_TEST_PG is set.
 */

import { assertEquals, assertMatch } from '@std/assert';
import { ADMIN_ACCESS } from '../../../../lib/access/mod.ts';
import type { AccessSetResult, CommentEntry, CommentsRepair, ShareLinkCreated } from '../../../../lib/api/mod.ts';
import { PG_URL, pgTestContext } from '../../../../testing/gates.ts';
import { createTestContext, ShellClient, testCommands } from '../../../../testing/mod.ts';
import type { SystemTestOptions } from '../../../../testing/system-test-harness.ts';

const scenario = (options: SystemTestOptions) => async (t: Deno.TestContext) => {
  const testCtx = createTestContext({ boot: true, ...options });
  const { vfs } = await testCtx.setup();
  const admin = await testCtx.server.createShellClient();
  const cmd = testCommands(admin);
  const shells: ShellClient[] = [];
  const signIn = async (username: string) => {
    const shell = await testCtx.server.createShellClient({ username, password: 'hunter2' });
    shells.push(shell);
    return shell;
  };
  /** Someone not signed in who has opened a link `shell` made to `path`. */
  const visitor = async (shell: ShellClient, path: string) => {
    const { link } = await shell.execJson<ShareLinkCreated>(`share-link create ${path}`);
    const client = await testCtx.server.createShellClient({ login: false });
    shells.push(client);
    await testCommands(client).shouldSucceed(`share-link open ${link.token} --session`);
    return { client, uid: (await vfs.get(ADMIN_ACCESS, `/var/links/${link.id}`)).attrs.uid as number };
  };
  /** A photo of anna's, in the family's group. */
  const photo = async (path: string, mode: string) => {
    await cmd.shouldSucceed(`echo picture > ${path} && chown anna:family ${path} && chmod ${mode} ${path}`);
  };
  const comment = async (shell: ShellClient, path: string, body: string) => {
    const { slug } = await shell.execJson<CommentEntry>(`comment add ${path} --body ${body}`);
    return `${path}/comments/${slug}`;
  };
  const modeOf = async (path: string) => (await vfs.get(ADMIN_ACCESS, path)).props.mode & 0o777;
  const reads = async (shell: ShellClient, path: string) => (await shell.exec(`cat ${path}`)).success;
  const listed = async (shell: ShellClient, path: string) => (await shell.execJson<CommentEntry[]>(`comment list ${path}`)).map((entry) => entry.body);

  try {
    let anna: ShellClient;
    let bo: ShellClient;
    let carl: ShellClient;
    let elsewhere: ShellClient;

    await t.step('setup: photos of the family, and a visitor with a link to another one', async () => {
      await cmd.shouldSucceed('group-create family');
      for (const name of ['anna', 'bo', 'carl']) await cmd.shouldSucceed(`user-create ${name} && user-passwd ${name} --new-password hunter2`);
      await cmd.shouldSucceed('group-add-member family anna && group-add-member family bo');
      await cmd.shouldSucceed('mkdir -p /things && chown anna:family /things && chmod 0771 /things');
      [anna, bo, carl] = [await signIn('anna'), await signIn('bo'), await signIn('carl')];
      await photo('/things/other.jpg', '0771');
      elsewhere = (await visitor(anna, '/things/other.jpg')).client;
    });

    await t.step('a comment is closed to a visitor whose link opens something else', async () => {
      await photo('/things/closed.jpg', '0771');
      const path = await comment(bo, '/things/closed.jpg', 'quiet');
      assertEquals(await modeOf(path), 0o660);
      for (const shell of [elsewhere, carl]) {
        assertEquals(await reads(shell, path), false);
        assertEquals((await shell.exec(`stat ${path}`)).success, false);
      }
      assertEquals(await listed(anna, '/things/closed.jpg'), ['quiet']);
    });

    await t.step("a link's visitor reads the comments on what it opens, those there before it and after, whoever wrote them", async () => {
      await photo('/things/linked.jpg', '0771');
      await comment(bo, '/things/linked.jpg', 'before');
      const { client } = await visitor(anna, '/things/linked.jpg');
      await comment(bo, '/things/linked.jpg', 'after');
      assertEquals(await listed(client, '/things/linked.jpg'), ['before', 'after']);
    });

    await t.step("a photo's owner outside its group reads the comments on it, and so does whoever they let in", async () => {
      await photo('/things/apart.jpg', '0771');
      await cmd.shouldSucceed('chown carl:family /things/apart.jpg');
      const path = await comment(bo, '/things/apart.jpg', 'new');
      const earlier = await comment(bo, '/things/apart.jpg', 'earlier');
      await vfs.update(ADMIN_ACCESS, earlier, { props: { mode: 0o664, acl: [] } });
      await cmd.shouldSucceed('comments-repair --apply');
      assertEquals([await modeOf(path), await modeOf(earlier)], [0o660, 0o660]);
      assertEquals(await listed(carl, '/things/apart.jpg'), ['new', 'earlier']);
      const { client } = await visitor(carl, '/things/apart.jpg');
      assertEquals(await listed(client, '/things/apart.jpg'), ['new', 'earlier']);
      assertEquals(await reads(elsewhere, path), false);
      // As the Access dialog saves, makes private and shares like another node.
      await photo('/things/like.jpg', '0771');
      await cmd.shouldSucceed('chown carl:family /things/like.jpg');
      for (const change of ['-b --mode 0771', '-b --drop-links --mode 0700', '--reference /things/like.jpg']) {
        const result = await carl.execJson<AccessSetResult>(`access-set /things/apart.jpg ${change}`);
        assertEquals([change, result.failed], [change, 0]);
        assertEquals([change, await listed(carl, '/things/apart.jpg')], [change, ['new', 'earlier']]);
      }
      assertEquals(await reads(elsewhere, path), false);
      await testCommands(carl).shouldSucceed('access-set /things/apart.jpg --mode 0775');
      assertEquals(await listed(elsewhere, '/things/apart.jpg'), ['new', 'earlier']);
    });

    await t.step("someone else's file in a folder named comments is no comment, and its folder's owner gets no entry on it", async () => {
      await cmd.shouldSucceed('mkdir -p /things/work/comments && echo mine > /things/work/comments/draft.txt');
      await cmd.shouldSucceed('chown -r carl:family /things/work && chown bo:family /things/work/comments/draft.txt && chmod 0600 /things/work/comments/draft.txt');
      await cmd.shouldSucceed('acl -r -m u:anna:r-x /things/work');
      const { acl } = (await vfs.get(ADMIN_ACCESS, '/things/work/comments/draft.txt')).props;
      assertEquals(acl?.length, 1);
      assertEquals(await reads(carl, '/things/work/comments/draft.txt'), false);
    });

    await t.step('a comment on what everyone else reads is read by them', async () => {
      await photo('/things/open.jpg', '0775');
      const path = await comment(bo, '/things/open.jpg', 'hello');
      assertEquals(await modeOf(path), 0o664);
      assertEquals(await listed(carl, '/things/open.jpg'), ['hello']);
      assertEquals(await listed(elsewhere, '/things/open.jpg'), ['hello']);
    });

    await t.step('comments-repair closes what an earlier release left open, and keeps those in who read it', async () => {
      await photo('/things/old.jpg', '0771');
      const old = await comment(bo, '/things/old.jpg', 'old');
      const open = await comment(bo, '/things/open.jpg', 'still');
      const own = await comment(bo, '/things/old.jpg', 'own');
      const { client, uid } = await visitor(anna, '/things/old.jpg');
      // As it was made, and passed over when the link was: open to all, without the link's entry.
      await vfs.update(ADMIN_ACCESS, old, { props: { mode: 0o664, acl: [] } });
      await vfs.update(ADMIN_ACCESS, own, { props: { mode: 0o644 } });
      await cmd.shouldSucceed('mkdir /things/comments && chmod 0770 /things/comments && echo text > /things/comments/notes.md && chmod 0664 /things/comments/notes.md');
      await vfs.update(ADMIN_ACCESS, '/things/comments/notes.md', { attrs: { mimetype: 'text/markdown' } });
      assertEquals(await reads(elsewhere, old), true);

      const dry = await admin.execJson<CommentsRepair>('comments-repair');
      assertEquals([dry.closed, dry.failed, dry.complete], [1, 0, true]);
      assertEquals(await modeOf(old), 0o664);
      const text = await admin.exec('comments-repair -v', { json: false });
      assertMatch(String(text.data), new RegExp(`to be closed: ${old}`));

      const done = await admin.execJson<CommentsRepair>('comments-repair --apply');
      assertEquals([done.checked, done.closed, done.failed], [dry.checked, 1, 0]);
      assertEquals([await modeOf(old), await modeOf(open), await modeOf(own)], [0o660, 0o664, 0o644]);
      assertEquals(await modeOf('/things/comments/notes.md'), 0o664);
      assertEquals((await vfs.get(ADMIN_ACCESS, old)).props.acl?.filter((entry) => entry.uid === uid).length, 1);
      assertEquals(await reads(elsewhere, old), false);
      assertEquals(await listed(client, '/things/old.jpg'), ['old', 'own']);
      assertEquals(await listed(anna, '/things/old.jpg'), ['old', 'own']);
      assertEquals((await admin.execJson<CommentsRepair>('comments-repair --apply')).closed, 0);
      await testCommands(bo).shouldFail('comments-repair');
    });

    await t.step('no link opens the comments on what keeps its words from visitors, however it reaches it', async () => {
      const paper = async (path: string) => {
        await photo(path, '0770');
        await vfs.update(ADMIN_ACCESS, path, { attrs: { visitorAttrs: ['title'] } });
      };
      /** `client` reads `path` and nothing said on it. */
      const reads0 = async (client: ShellClient, path: string) => {
        assertEquals(await reads(client, path), true, path);
        assertEquals(await listed(client, path), [], path);
        assertEquals((await client.exec(`ls ${path}/comments`)).success, false, path);
      };
      await paper('/things/bill.pdf');
      const before = await comment(bo, '/things/bill.pdf', 'before');
      const { link } = await anna.execJson<ShareLinkCreated>('share-link create /things/bill.pdf');
      const made = await anna.execJson<ShareLinkCreated>('share-link create /things/bill.pdf');
      assertEquals([made.failed, made.pinned], [0, 0]);
      const client = await testCtx.server.createShellClient({ login: false });
      shells.push(client);
      await testCommands(client).shouldSucceed(`share-link open ${link.token} --session`);
      const uid = (await vfs.get(ADMIN_ACCESS, `/var/links/${link.id}`)).attrs.uid as number;
      const after = await comment(bo, '/things/bill.pdf', 'after');
      await reads0(client, '/things/bill.pdf');
      for (const path of [before, after]) assertEquals(await reads(client, path), false);
      for (const shell of [anna, bo]) assertEquals(await listed(shell, '/things/bill.pdf'), ['before', 'after']);

      // The first comment of all made after the link, and one in a folder that is shared.
      await paper('/things/new.pdf');
      const fresh = await visitor(anna, '/things/new.pdf');
      await comment(bo, '/things/new.pdf', 'first');
      await reads0(fresh.client, '/things/new.pdf');
      await testCommands(anna).shouldSucceed('mkdir /things/papers && chmod 0770 /things/papers');
      await vfs.update(ADMIN_ACCESS, '/things/papers', { attrs: { visitorAttrs: ['title'] } });
      await photo('/things/papers/a.pdf', '0770');
      await comment(bo, '/things/papers/a.pdf', 'inside');
      const onFolder = await comment(bo, '/things/papers', 'folder');
      await cmd.shouldSucceed(
        'echo text > /things/papers/comments/kept.pdf && chown anna:family /things/papers/comments/kept.pdf && chmod 0770 /things/papers/comments/kept.pdf',
      );
      const folder = await visitor(anna, '/things/papers');
      await reads0(folder.client, '/things/papers/a.pdf');
      const onFolderLater = await comment(bo, '/things/papers', 'later');
      for (const path of [onFolder, onFolderLater]) assertEquals(await reads(folder.client, path), false);
      // A document someone keeps in a folder of that name is one of the folder's.
      assertEquals(await reads(folder.client, '/things/papers/comments/kept.pdf'), true);
      // A copy takes the links of the folder it is put in, but not on what is said of it.
      await testCommands(anna).shouldSucceed('cp -r /things/bill.pdf /things/papers/copy.pdf');
      assertEquals((await listed(anna, '/things/papers/copy.pdf')).length, 2);
      await reads0(folder.client, '/things/papers/copy.pdf');

      // As an earlier release left it: the entry on the folder and on each comment in it.
      const entry = { uid, mode: 0o5 };
      const leave = async () => {
        for (const path of ['/things/bill.pdf/comments', before, after]) {
          const acl = (await vfs.get(ADMIN_ACCESS, path)).props.acl ?? [];
          await vfs.update(ADMIN_ACCESS, path, { props: { acl: [...acl, entry] } });
        }
        assertEquals(await listed(client, '/things/bill.pdf'), ['before', 'after']);
      };
      await leave();
      await vfs.update(ADMIN_ACCESS, before, { props: { mode: 0o664 } });
      await comment(bo, '/things/bill.pdf', 'third');
      await comment(anna, '/things/bill.pdf', 'own');
      assertEquals(await listed(client, '/things/bill.pdf'), ['before', 'after']);
      const dry = await admin.execJson<CommentsRepair>('comments-repair');
      assertEquals([dry.closed, dry.failed], [3, 0]);
      assertEquals((await admin.execJson<CommentsRepair>('comments-repair --apply')).closed, 3);
      await reads0(client, '/things/bill.pdf');
      assertEquals(await modeOf(before), 0o660);
      for (const shell of [anna, bo]) assertEquals(await listed(shell, '/things/bill.pdf'), ['before', 'after', 'third', 'own']);
      assertEquals((await admin.execJson<CommentsRepair>('comments-repair --apply')).closed, 0);
      // Sharing it anew mends it too.
      await leave();
      await testCommands(anna).shouldSucceed('access-set /things/bill.pdf -b --mode 0770');
      await reads0(client, '/things/bill.pdf');
    });
  } finally {
    for (const shell of shells) shell.close();
    admin.close();
    await testCtx.teardown();
  }
};

Deno.test({ name: 'who reads a comment: memory store', sanitizeResources: false, sanitizeOps: false }, scenario({}));

Deno.test({ name: 'who reads a comment: PostgreSQL', ignore: !PG_URL, sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const pg = pgTestContext();
  try {
    await scenario({ pg: { pool: pg.pool, prefix: pg.prefix } })(t);
  } finally {
    await pg.teardown();
  }
});
