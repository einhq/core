/**
 * A softlink is found by a query, counted by an aggregate, and told of by an event only where the
 * caller may list the folder it is in: it is made readable by all, and names its target to whoever
 * finds it. A lookup by target finds those the caller can reach, or with `listed` the same as a query.
 */

import { assertEquals, assertRejects } from '@std/assert';
import type { Access } from '../../lib/access/mod.ts';
import { ADMIN_ACCESS } from '../../lib/access/mod.ts';
import { createTestVfs } from '../../testing/test-vfs.ts';
import { type LinkEntry, NodeAccessDeniedError } from '../mod.ts';
import { mkdir } from './helpers.ts';

const FAMILY = 4000;
const BO: Access = { uid: 5000, gid: 5000, gids: [5000, FAMILY] };
const CY: Access = { uid: 6000, gid: 6000, gids: [6000] };
/** Cy, once in the family, showing things as it. */
const SHOWN: Access = { uid: 6000, gid: 6000, gids: [6000, FAMILY], showAs: FAMILY };

Deno.test('softlinks in a folder that may be passed and not listed', async (t) => {
  const ctx = await createTestVfs();
  const mounted = await createTestVfs();
  const { vfs } = ctx;

  const link = async (dir: string, name: string) => {
    await vfs.create(ADMIN_ACCESS, 'softlink', dir, name, { props: { mode: 0o777, softlink: `/private/${name}` }, attrs: { name, tag: 'link' } });
  };
  const found = async (access: Access, extra: Record<string, unknown> = {}) =>
    (await vfs.query(access, { types: ['softlink'], limit: 50, ...extra })).map((entry) => entry.absPath).sort();
  const count = async (access: Access, extra: Record<string, unknown> = {}) =>
    (await vfs.aggregate(access, { where: [{ ref: 'tag', op: 'eq', value: 'link' }], group: [{ column: 'type' }], ...extra })).reduce((sum, bucket) => sum + bucket.count, 0);

  try {
    // An album as one made without a mode is: the family lists it, anyone else only passes.
    await mkdir(vfs, ADMIN_ACCESS, '/', 'albums', 0o755);
    await mkdir(vfs, ADMIN_ACCESS, '/albums', 'party', 0o771);
    await vfs.update(ADMIN_ACCESS, '/albums/party', { props: { gid: FAMILY } });
    await mkdir(vfs, ADMIN_ACCESS, '/', 'open', 0o755);
    await link('/albums/party', 'a-secret.jpg');
    await link('/open', 'b-shown.jpg');

    await t.step('are found and counted for whoever may list it alone', async () => {
      await assertRejects(() => vfs.children(CY, '/albums/party'), NodeAccessDeniedError);
      assertEquals(await found(CY), ['/open/b-shown.jpg']);
      assertEquals(await found(CY, { types: undefined, where: [{ ref: 'tag', op: 'eq', value: 'link' }] }), ['/open/b-shown.jpg']);
      assertEquals(await count(CY), 1);
      for (const access of [BO, SHOWN, ADMIN_ACCESS, { ...ADMIN_ACCESS, seesHidden: false }]) {
        assertEquals(await found(access), ['/albums/party/a-secret.jpg', '/open/b-shown.jpg']);
        assertEquals(await count(access), 2);
      }
    });

    await t.step('do not cut a page short', async () => {
      assertEquals(await found(CY, { limit: 1, orderBy: { ref: 'name', dir: 'asc' } }), ['/open/b-shown.jpg']);
    });

    await t.step('are found by the paths whose folder may be listed', async () => {
      await mkdir(vfs, ADMIN_ACCESS, '/', 'more', 0o755);
      await vfs.link(ADMIN_ACCESS, '/albums/party/a-secret.jpg', '/more', 'linked.jpg', { readlink: true });
      assertEquals(await found(CY), ['/more/linked.jpg', '/open/b-shown.jpg']);
      assertEquals(await count(CY), 2);
    });

    await t.step('are found by their target where they may be listed, when asked so', async () => {
      const paths = (links: LinkEntry[]) => links.map((each) => each.absPath).sort();
      const targets = ['/private/a-secret.jpg', '/private/b-shown.jpg'];
      const all = ['/albums/party/a-secret.jpg', '/more/linked.jpg', '/open/b-shown.jpg'];
      for (const [access, listed] of [[CY, all.slice(1)], [BO, all], [SHOWN, all], [ADMIN_ACCESS, all]] as const) {
        assertEquals(paths(await vfs.findLinks(access, targets, 50, { listed: true })), listed);
        assertEquals(paths(await vfs.findLinksUnder(access, ['/private'], 50, { listed: true })), listed);
        assertEquals(paths(await vfs.findLinks(access, targets, 50)), all);
        assertEquals(paths(await vfs.findLinksUnder(access, ['/private'], 50)), all);
      }
      // Links left out do not take the place of one that is not.
      for (let n = 0; n < 9; n++) await vfs.create(ADMIN_ACCESS, 'softlink', '/albums/party', `many-${n}.jpg`, { props: { mode: 0o777, softlink: '/many.jpg' } });
      await vfs.create(ADMIN_ACCESS, 'softlink', '/open', 'many.jpg', { props: { mode: 0o777, softlink: '/many.jpg' } });
      assertEquals(paths(await vfs.findLinks(CY, '/many.jpg', 1, { listed: true })), ['/open/many.jpg']);
      assertEquals((await vfs.findLinks(CY, '/many.jpg', 3)).length, 3);
      await vfs.unlink(ADMIN_ACCESS, '/open/many.jpg', '/open', { follow: false });
      // A relative link is looked up apart from the others.
      await vfs.create(ADMIN_ACCESS, 'softlink', '/albums/party', 'relative.jpg', { props: { mode: 0o777, softlink: '../../elsewhere.jpg' } });
      assertEquals(paths(await vfs.findLinks(CY, '/elsewhere.jpg', 50)), ['/albums/party/relative.jpg']);
      assertEquals(paths(await vfs.findLinks(CY, '/elsewhere.jpg', 50, { listed: true })), []);
      assertEquals(paths(await vfs.findLinks(BO, '/elsewhere.jpg', 50, { listed: true })), ['/albums/party/relative.jpg']);
      await vfs.unlink(ADMIN_ACCESS, '/albums/party/relative.jpg', '/albums/party', { follow: false });
    });

    await t.step('are told of by events to whoever may list the folder alone', async () => {
      const heard = async (access: Access, dir: string): Promise<string[]> => {
        const events: string[] = [];
        const sub = await vfs.subscribe!(() => access, (event) => void events.push(`${event.type} ${event.path}`), {
          pathPrefix: dir,
          eventTypes: ['created', 'updated', 'moved', 'deleted'],
        });
        try {
          // Handlers are awaited by the write, so what it told is here when it returns.
          await link(dir, 'new.jpg');
          await vfs.updateEach(ADMIN_ACCESS, [{ ref: `${dir}/new.jpg`, follow: false, props: { softlink: '/private/other.jpg' } }]);
          await vfs.rename(ADMIN_ACCESS, dir, 'new.jpg', dir, 'newer.jpg');
          await vfs.unlink(ADMIN_ACCESS, `${dir}/newer.jpg`, dir, { follow: false });
          await mkdir(vfs, ADMIN_ACCESS, dir, 'folder', 0o755);
          await vfs.unlink(ADMIN_ACCESS, `${dir}/folder`, dir);
        } finally {
          await sub.unsubscribe();
        }
        return events;
      };
      const ofLink = (dir: string) => [`created ${dir}/new.jpg`, `updated ${dir}/new.jpg`, `moved ${dir}/newer.jpg`, `deleted ${dir}/newer.jpg`];
      const ofFolder = (dir: string) => [`created ${dir}/folder`, `deleted ${dir}/folder`];

      assertEquals(await heard(CY, '/albums/party'), ofFolder('/albums/party'));
      assertEquals(await heard(CY, '/open'), [...ofLink('/open'), ...ofFolder('/open')]);
      for (const access of [BO, SHOWN, ADMIN_ACCESS, { ...ADMIN_ACCESS, seesHidden: false }]) {
        assertEquals(await heard(access, '/albums/party'), [...ofLink('/albums/party'), ...ofFolder('/albums/party')]);
      }
    });

    await t.step('are not told to have come from a folder that may not be listed', async () => {
      const heard: (string | undefined)[][] = [];
      const subs = [];
      for (const [who, access] of [['cy', CY], ['bo', BO]] as const) {
        subs.push(await vfs.subscribe!(() => access, (event) => void heard.push([who, event.path, event.fromPath]), { eventTypes: ['moved'] }));
      }
      await link('/albums/party', 'was-secret.jpg');
      await vfs.rename(ADMIN_ACCESS, '/albums/party', 'was-secret.jpg', '/open', 'plain.jpg');
      await vfs.rename(ADMIN_ACCESS, '/open', 'plain.jpg', '/more', 'plain.jpg');
      await vfs.unlink(ADMIN_ACCESS, '/more/plain.jpg', '/more', { follow: false });
      for (const sub of subs) await sub.unsubscribe();
      assertEquals(heard, [
        ['cy', '/open/plain.jpg', undefined],
        ['bo', '/open/plain.jpg', '/albums/party/was-secret.jpg'],
        ['cy', '/more/plain.jpg', '/open/plain.jpg'],
        ['bo', '/more/plain.jpg', '/open/plain.jpg'],
      ]);
    });

    await t.step('are left out in a mount too', async () => {
      await mkdir(mounted.vfs, ADMIN_ACCESS, '/', 'inner', 0o771);
      await mounted.vfs.create(ADMIN_ACCESS, 'softlink', '/inner', 'c-secret.jpg', { props: { mode: 0o777, softlink: '/private/c' }, attrs: { name: 'c', tag: 'link' } });
      await mkdir(vfs, ADMIN_ACCESS, '/', 'mnt', 0o755);
      await vfs.mount(ADMIN_ACCESS, '/mnt', mounted.vfs);
      assertEquals(await found(CY), ['/more/linked.jpg', '/open/b-shown.jpg']);
      assertEquals(await count(CY), 2);
      assertEquals((await found(ADMIN_ACCESS)).includes('/mnt/inner/c-secret.jpg'), true);
      assertEquals((await vfs.findLinks(CY, '/private/c', 50)).map((each) => each.absPath), ['/mnt/inner/c-secret.jpg']);
      assertEquals(await vfs.findLinks(CY, '/private/c', 50, { listed: true }), []);

      const heard: string[] = [];
      const subs = [];
      for (const [who, access] of [['cy', CY], ['admin', ADMIN_ACCESS]] as const) {
        subs.push(await vfs.subscribe!(() => access, (event) => void heard.push(`${who} ${event.path}`), { pathPrefix: '/mnt/inner', eventTypes: ['created'] }));
      }
      await link('/mnt/inner', 'd.jpg');
      for (const sub of subs) await sub.unsubscribe();
      assertEquals(heard, ['admin /mnt/inner/d.jpg']);
      await vfs.unmount(ADMIN_ACCESS, '/mnt');
    });
  } finally {
    await mounted.dispose();
    await ctx.dispose();
  }
});
