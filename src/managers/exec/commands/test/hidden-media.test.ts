/**
 * Hidden media (EIN-2042, EIN-2119) gives nothing away through what is derived from it or kept of
 * it. A folder holding a hidden node its caller does not see is neither removed nor moved by them,
 * and nothing of it goes first; a recursive delete that would stop part-way stops before anything
 * goes. A file read only by showing hidden things is not kept by the browser. A screen never sees
 * hidden things. Labels count only what the reader may read. A softlink to a hidden node, or into a
 * hidden album, is listed only to whoever may read what it leads to (EIN-2075). Run on the memory
 * store, and on PostgreSQL when EIN_TEST_PG is set.
 */

import { assert, assertEquals, assertFalse, assertRejects } from '@std/assert';
import { dirname } from '@std/path';
import { type Access, ADMIN_ACCESS, storedAccess } from '../../../../lib/access/mod.ts';
import { TAGS_ROOT } from '../../../../lib/paths.ts';
import type { LabelEntry, StarEntry } from '../../../../lib/api/mod.ts';
import { accessOfUser } from '../../../../lib/auth/member-gids.ts';
import { MODE_HIDDEN } from '../../../../lib/mode/mod.ts';
import { PG_URL, pgTestContext } from '../../../../testing/gates.ts';
import { ShellClient, testCommands } from '../../../../testing/mod.ts';
import { SystemTestHarness, type SystemTestOptions } from '../../../../testing/system-test-harness.ts';
import { NodeHoldsHiddenError } from '../../../../vfs/errors.ts';
import type { SessionAttrs } from '../../../../vfs/types/session.ts';

const FAMILY = 7600;

/** What makes a node its owner's alone, and hidden. */
const MAKE_PRIVATE = `access-set --mode 0700 -b --drop-links --pin --hide`;

/** Private media's mode. */
const PRIVATE = 0o700 | MODE_HIDDEN;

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
  const withHidden = async (username: string): Promise<Access> => ({ ...await accessOf(username), seesHidden: true });
  const fails = async (shell: ShellClient, command: string, message: string) => {
    const result = await shell.exec(command);
    assertFalse(result.success, `${command} succeeded`);
    assert(result.error?.includes(message), `${command}: ${result.error}`);
  };
  const there = async (...paths: string[]) => {
    for (const path of paths) assert(await vfs.exists(ADMIN_ACCESS, path), `${path} is gone`);
  };
  const own = async (uid: number, gid: number, mode: number, ...paths: string[]) => {
    for (const path of paths) await vfs.update(ADMIN_ACCESS, path, { props: { uid, gid, mode } });
  };
  const file = async (path: string, text: string, attrs: Record<string, unknown> = {}) => {
    await cmd.shouldSucceed(`echo ${text} > ${path}`);
    await vfs.update(ADMIN_ACCESS, path, { attrs: { mimetype: 'image/jpeg', ...attrs } });
  };
  /** A photo of anna's in `album`, shared with the family, with one rendition below it. */
  const photo = async (album: string, name: string) => {
    const path = `${album}/${name}`;
    await file(path, name);
    await cmd.shouldSucceed(`mkdir ${path}/thumbnails`);
    const id = (await vfs.get(ADMIN_ACCESS, path)).id;
    await file(`${path}/thumbnails/grid.webp`, `${name}-grid`, { mimetype: 'image/webp', sourceId: id });
    const anna = await accessOf('anna');
    await own(anna.uid, FAMILY, 0o770, path, `${path}/thumbnails`, `${path}/thumbnails/grid.webp`);
    return path;
  };

  try {
    await t.step('setup: a family, and an album with a private photo among others', async () => {
      await cmd.shouldSucceed(`group-create family --gid ${FAMILY}`);
      for (const name of ['anna', 'bo']) {
        await cmd.shouldSucceed(`user-create ${name} && user-passwd ${name} --new-password hunter2 && group-add-member family ${name}`);
      }
      await cmd.shouldSucceed('mkdir -p /share && chmod 1777 /share');
      await cmd.shouldSucceed('mkdir /share/album /share/other');
      await own((await accessOf('anna')).uid, FAMILY, 0o770, '/share/album', '/share/other');
      await photo('/share/album', 'beach.jpg');
      await photo('/share/album', 'secret.jpg');
      await testCommands(await signIn('anna')).shouldSucceed(`${MAKE_PRIVATE} /share/album/secret.jpg`);
      assertEquals((await vfs.get(ADMIN_ACCESS, '/share/album/secret.jpg/thumbnails/grid.webp')).props.mode, PRIVATE);
    });

    await t.step('a folder holding hidden media is not removed by whoever does not see it, and nothing in it goes', async () => {
      const kept = ['/share/album/beach.jpg/thumbnails/grid.webp', '/share/album/secret.jpg/thumbnails/grid.webp'];
      for (const name of ['anna', 'bo']) {
        const shell = await signIn(name);
        await fails(shell, 'rm -r /share/album', "'/share/album' holds something hidden");
        await fails(shell, 'trash put /share/album', "'/share/album' holds something hidden");
        await there('/share/album', ...kept);
      }
      // Its owner cannot remove it by name with hidden things hidden either, alone or with what it holds.
      const anna = await accessOf('anna');
      for (const recursive of [false, true]) {
        await assertRejects(
          () => vfs.unlink(anna, '/share/album/secret.jpg', '/share/album', { recursive }),
          NodeHoldsHiddenError,
          "'/share/album/secret.jpg' is something hidden",
        );
      }
      await fails(await signIn('anna'), 'rm -r /share/album/secret.jpg', "'/share/album/secret.jpg' is something hidden");
      await there(...kept);
    });

    await t.step('a folder holding hidden media moves only within its folder, or once hidden things show', async () => {
      const anna = await signIn('anna');
      await fails(anna, 'mv /share/album /share/other/', "'/share/album' holds something hidden");
      await there('/share/album/secret.jpg');
      await testCommands(anna).shouldSucceed('mv /share/album /share/renamed && mv /share/renamed /share/album');
      await testCommands(anna).shouldSucceed('hidden on --password=hunter2');
      await testCommands(anna).shouldSucceed('mv /share/album /share/other/album && mv /share/other/album /share/album');
      await there('/share/album/secret.jpg/thumbnails/grid.webp');
    });

    await t.step('a recursive delete that would stop part-way stops before anything goes', async () => {
      await cmd.shouldSucceed('mkdir -p /share/mixed/a/b /share/mixed/locked && echo c > /share/mixed/a/b/c.txt && echo x > /share/mixed/locked/x.txt');
      const bo = await accessOf('bo');
      await own(bo.uid, bo.gid, 0o755, '/share/mixed', '/share/mixed/a', '/share/mixed/a/b', '/share/mixed/a/b/c.txt');
      await own(ADMIN_ACCESS.uid, ADMIN_ACCESS.gid, 0o755, '/share/mixed/locked', '/share/mixed/locked/x.txt');
      await fails(await signIn('bo'), 'rm -r /share/mixed', "'w' on node: /share/mixed/locked");
      await there('/share/mixed/a/b/c.txt', '/share/mixed/locked/x.txt');
      await cmd.shouldSucceed('rm -r /share/mixed');
    });

    await t.step('a file read only by showing hidden things goes out not to be stored', async () => {
      const on = await harness.createHttpSession({ ...await withHidden('anna'), sid: crypto.randomUUID() });
      const off = await harness.createHttpSession({ ...await accessOf('anna'), sid: crypto.randomUUID() });
      const get = async (cookie: string, path: string) => {
        const res = await fetch(`${baseUrl}/file${path}`, { headers: { cookie } });
        await res.body?.cancel();
        return { status: res.status, cache: res.headers.get('cache-control') };
      };
      assertEquals(await get(on.cookie, '/share/album/secret.jpg/thumbnails/grid.webp'), { status: 200, cache: 'no-store' });
      assertEquals(await get(on.cookie, '/share/album/secret.jpg'), { status: 200, cache: 'no-store' });
      assertEquals(await get(on.cookie, '/share/album/beach.jpg/thumbnails/grid.webp'), { status: 200, cache: 'private, max-age=3600, stale-while-revalidate=86400' });
      assertEquals(await get(off.cookie, '/share/album/beach.jpg'), { status: 200, cache: null });
      assertFalse((await get(off.cookie, '/share/album/secret.jpg/thumbnails/grid.webp')).status === 200);
    });

    await t.step('a screen never sees hidden things, whoever casts showing them', async () => {
      const on = await withHidden('anna');
      await assertRejects(() => devices.fileTicket(on, '/share/album/secret.jpg'));
      const ticket = await devices.fileTicket(on, '/share/album/beach.jpg');
      assertEquals(devices.fileTicketAccess(ticket, '/share/album/beach.jpg')?.seesHidden, undefined);
      const page = devices.pageSignIn(on, '/');
      const res = await fetch(`${baseUrl}${page}`, { redirect: 'manual' });
      await res.body?.cancel();
      assertEquals(res.status, 303);
      const sessions = await vfs.children<SessionAttrs>(ADMIN_ACCESS, '/var/sessions');
      const opened = sessions.map((entry) => storedAccess(entry.node.attrs.access)).find((access) => access.link?.id === 'page');
      assert(opened);
      assertEquals(opened.seesHidden, undefined);
      await devices.endPageSignIn(page);
    });

    await t.step('labels count only what the reader may read', async () => {
      const anna = await signIn('anna');
      await testCommands(anna).shouldSucceed('hidden on --password=hunter2');
      await testCommands(anna).shouldSucceed('label add /share/album/secret.jpg sailboat && label add /share/album/beach.jpg sailboat harbour');
      const labels = async (shell: ShellClient) => await shell.execJson<LabelEntry[]>('label list');
      assertEquals(await labels(anna), [{ label: 'harbour', count: 1 }, { label: 'sailboat', count: 2 }]);
      assertEquals(await labels(await signIn('bo')), [{ label: 'harbour', count: 1 }, { label: 'sailboat', count: 1 }]);
      assertEquals(await labels(await signIn('anna')), [{ label: 'harbour', count: 1 }, { label: 'sailboat', count: 1 }]);
    });

    await t.step('a link to media made private is listed only to whoever may read it, and to everyone once it is not', async () => {
      await photo('/share/album', 'harbour.jpg');
      const anna = testCommands(await signIn('anna'));
      await anna.shouldSucceed('label add /share/album/harbour.jpg lighthouse');
      await anna.shouldSucceed('ln -s /share/album/harbour.jpg /share/other/absolute && ln -s ../album/harbour.jpg /share/other/relative');
      const links = [`${TAGS_ROOT}/lighthouse/harbour.jpg`, '/share/other/absolute', '/share/other/relative'].sort();
      const listed = async (access: Access) =>
        [
          ...(await vfs.children(access, `${TAGS_ROOT}/lighthouse`)).map((entry) => `${TAGS_ROOT}/lighthouse/${entry.name}`),
          ...(await vfs.children(access, '/share/other')).map((entry) => `/share/other/${entry.name}`),
        ].filter((path) => links.includes(path)).sort();
      assertEquals(await listed(await accessOf('bo')), links);

      await anna.shouldSucceed(`${MAKE_PRIVATE} /share/album/harbour.jpg`);
      for (const link of links) {
        const { props } = await vfs.get(ADMIN_ACCESS, link, { readlink: true });
        assertEquals([props.uid, props.mode], [(await accessOf('anna')).uid, PRIVATE], link);
      }
      assertEquals(await listed(await accessOf('bo')), []);
      assertEquals(await listed(await accessOf('anna')), []);
      assertEquals(await listed(await withHidden('anna')), links);

      // Shared with the family again: anyone's links once more.
      const on = testCommands(await signIn('anna'));
      await on.shouldSucceed('hidden on --password=hunter2');
      await on.shouldSucceed('access-set --group family --mode 0770 --unpin --unhide /share/album/harbour.jpg');
      assertEquals(await listed(await accessOf('bo')), links);
      for (const link of links) {
        const { props } = await vfs.get(ADMIN_ACCESS, link, { readlink: true });
        assertEquals(props.mode, 0o777, link);
        assertEquals(props.gid, (await vfs.get(ADMIN_ACCESS, dirname(link))).props.gid, link);
      }
    });

    await t.step('a link into an album made private is hidden with it, and one made to private media from the start', async () => {
      await cmd.shouldSucceed('mkdir /share/trip');
      await own((await accessOf('anna')).uid, FAMILY, 0o770, '/share/trip');
      await photo('/share/trip', 'pier.jpg');
      const bo = testCommands(await signIn('bo'));
      await bo.shouldSucceed('ln -s /share/trip/pier.jpg /share/other/pier && mkdir /share/bo && ln -s /share/trip/pier.jpg /share/bo/pier');
      await testCommands(await signIn('anna')).shouldSucceed(`${MAKE_PRIVATE} --no-recursive /share/trip`);
      assertEquals((await vfs.get(ADMIN_ACCESS, '/share/other/pier', { readlink: true })).props.mode, PRIVATE);
      assertFalse((await vfs.children(await accessOf('bo'), '/share/other')).some((entry) => entry.name === 'pier'));

      // A folder's access changed from above leaves the hidden link as it is; a link holds no
      // hidden media, so its folder goes as any other.
      await cmd.shouldSucceed('access-set --mode 0775 /share/other');
      assertEquals((await vfs.get(ADMIN_ACCESS, '/share/other/pier', { readlink: true })).props.mode, PRIVATE);
      await bo.shouldSucceed('rm -r /share/bo');
      assertFalse(await vfs.exists(ADMIN_ACCESS, '/share/bo'));

      const shell = await signIn('anna');
      const on = testCommands(shell);
      await on.shouldSucceed('hidden on --password=hunter2');
      await on.shouldSucceed('label add /share/album/secret.jpg lighthouse && star /share/album/secret.jpg');
      const tagged = await vfs.children(ADMIN_ACCESS, `${TAGS_ROOT}/lighthouse`);
      const secret = tagged.find((entry) => entry.node.props.softlink === '/share/album/secret.jpg');
      assertEquals(secret?.node.props.mode, PRIVATE);
      assertFalse((await vfs.children(await accessOf('bo'), `${TAGS_ROOT}/lighthouse`)).some((entry) => entry.name === secret?.name));
      assertEquals((await shell.execJson<StarEntry[]>('star list')).map((star) => star.target), ['/share/album/secret.jpg']);
      assertEquals(await (await signIn('anna')).execJson<StarEntry[]>('star list'), []);
    });
  } finally {
    for (const shell of shells) shell.close();
    admin.close();
    await harness.stop();
  }
};

Deno.test({ name: 'hidden media: memory store', sanitizeResources: false, sanitizeOps: false }, scenario({}));

Deno.test({ name: 'hidden media: PostgreSQL', ignore: !PG_URL, sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const pg = pgTestContext();
  try {
    await scenario({ pg: { pool: pg.pool, prefix: pg.prefix } })(t);
  } finally {
    await pg.teardown();
  }
});
