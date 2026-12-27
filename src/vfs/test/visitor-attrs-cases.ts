/**
 * What a node that lists the attributes a visitor reads keeps from one, whichever call answers; run
 * against the memory store and, in the PG tier, PgStore.
 */

import { assertEquals } from '@std/assert';
import { type Access, ADMIN_ACCESS, GUEST_ACCESS, LINK_UID_BASE, VISITOR_ATTRS_ATTR } from '../../lib/access/mod.ts';
import type { LocalNodeVFS } from '../local-node-vfs.ts';
import type { NodeEvent } from '../types.ts';
import { mkdir } from './helpers.ts';

const LINK_UID = LINK_UID_BASE + 7;
const LINK: Access = { uid: LINK_UID, gid: LINK_UID, gids: [], link: { id: 'a', uid: LINK_UID } };
const MEMBER: Access = { uid: 5000, gid: 5000, gids: [5000, 4000] };
/** Links that show things as an account: one that reads the paper by itself, and one that does not. */
const AS_MEMBER: Access = { ...MEMBER, link: LINK.link };
const AS_OTHER: Access = { uid: 6000, gid: 6000, gids: [6000], link: LINK.link };

const SAID = { name: 'bill.pdf', mimetype: 'application/pdf', title: 'Bill', note: 'ours', labels: ['home'], amount: 5 };
const TOLD = { name: 'bill.pdf', mimetype: 'application/pdf', title: 'Bill' };

export const visitorAttrsCases = async (vfs: LocalNodeVFS, step: (name: string, fn: () => Promise<void>) => Promise<unknown>): Promise<void> => {
  const acl = [{ uid: LINK_UID, mode: 0o5 }];
  await mkdir(vfs, ADMIN_ACCESS, '/', 'papers', 0o755);
  const make = (name: string, attrs: Record<string, unknown>) =>
    vfs.create(ADMIN_ACCESS, 'file', '/papers', name, { props: { uid: 1, gid: 4000, mode: 0o750, acl }, attrs: { ...attrs, name } });
  const { id } = await make('bill.pdf', { ...SAID, [VISITOR_ATTRS_ATTR]: ['title'] });
  await make('plain.pdf', { note: 'for all' });
  const full = { ...SAID, [VISITOR_ATTRS_ATTR]: ['title'] };
  const path = '/papers/bill.pdf';

  /** The paper's attrs as each call that gives nodes gives them to `access`. */
  const everywhere = async (access: Access) => {
    const [listed] = (await vfs.children(access, '/papers')).filter((entry) => entry.name === 'bill.pdf');
    const [many] = await vfs.childrenMany(access, ['/papers']);
    const [queried] = await vfs.query(access, { types: ['file'], where: [{ ref: 'name', op: 'eq', value: 'bill.pdf' }], limit: 5 });
    return [
      (await vfs.get(access, path)).attrs,
      listed.node.attrs,
      many.status === 'fulfilled' ? many.value.find((entry) => entry.name === 'bill.pdf')?.node.attrs : many.reason,
      (await vfs.getNodesByIds(access, [id])).get(id)?.attrs,
      queried.node.attrs,
    ];
  };

  await step('a visitor is given the attributes it lists and those of its content', async () => {
    for (const attrs of await everywhere(LINK)) assertEquals(attrs, TOLD);
    await vfs.update(ADMIN_ACCESS, path, { props: { mode: 0o754 } });
    for (const attrs of await everywhere(GUEST_ACCESS)) assertEquals(attrs, TOLD);
    await vfs.update(ADMIN_ACCESS, path, { props: { mode: 0o750 } });
  });

  await step('an account is given them all, and so is a link that shows things as one that reads it', async () => {
    for (const access of [ADMIN_ACCESS, MEMBER, AS_MEMBER]) for (const attrs of await everywhere(access)) assertEquals(attrs, full);
    for (const attrs of await everywhere(AS_OTHER)) assertEquals(attrs, TOLD);
  });

  await step('a listing of some attributes keeps the same ones', async () => {
    const [entry] = (await vfs.children(LINK, '/papers', { attrs: ['name', 'note'] })).filter((each) => each.name === 'bill.pdf');
    assertEquals([entry.node.attrs.note, entry.node.attrs[VISITOR_ATTRS_ATTR]], [undefined, undefined]);
  });

  await step('a node without the list gives a visitor every attribute', async () => {
    assertEquals((await vfs.get(LINK, '/papers/plain.pdf')).attrs, { note: 'for all', name: 'plain.pdf' });
  });

  await step('what is no list keeps everything but the content', async () => {
    await vfs.update(ADMIN_ACCESS, path, { attrs: { [VISITOR_ATTRS_ATTR]: true } });
    assertEquals((await vfs.get(LINK, path)).attrs, { name: 'bill.pdf', mimetype: 'application/pdf' });
    await vfs.update(ADMIN_ACCESS, path, { attrs: { [VISITOR_ATTRS_ATTR]: ['title'] } });
  });

  await step('no query, order or count by a kept attribute answers a visitor', async () => {
    const found = async (access: Access, query: Partial<Parameters<typeof vfs.query>[1]>) =>
      (await vfs.query(access, { types: ['file'], limit: 5, ...query })).map((entry) => entry.absPath);
    const counted = async (access: Access, query: Partial<Parameters<typeof vfs.aggregate>[1]>) =>
      (await vfs.aggregate(access, { types: ['file'], group: [{ column: 'type' }], ...query })).map((
        bucket,
      ) => [...bucket.key, bucket.count, ...Object.values(bucket.counts ?? {})]);
    const byNote = { where: [{ ref: 'note', op: 'eq', value: 'ours' }] } as const;
    const asked = async (access: Access) => [
      await found(access, { where: [...byNote.where] }),
      await found(access, { orderBy: { ref: 'amount', dir: 'asc' } }),
      await counted(access, { where: [...byNote.where] }),
      await counted(access, { group: [{ ref: 'labels', each: true }] }),
      await counted(access, { within: '/papers', counts: { ours: [...byNote.where] } }),
    ];
    const nothing = [[], [], [], [], [['file', 1, 0]]];
    assertEquals(await asked(LINK), nothing);
    assertEquals(await asked(AS_OTHER), nothing);
    const all = [[path], [path], [['file', 1]], [['home', 1]], [['file', 2, 1]]];
    assertEquals(await asked(MEMBER), all);
    assertEquals(await asked(AS_MEMBER), all);
    assertEquals(await counted(LINK, {}), [['file', 2]]);
  });

  await step('what is made in a folder with the list takes it, but not what is kept under a file', async () => {
    await vfs.create(ADMIN_ACCESS, 'directory', '/papers', 'inbox', { props: { mode: 0o755 }, attrs: { [VISITOR_ATTRS_ATTR]: ['title'] } });
    await vfs.createTree(ADMIN_ACCESS, '/papers/inbox', [{ type: 'directory', name: 'sub', children: [{ type: 'file', name: 'a', attrs: { note: 'ours' } }] }]);
    await vfs.create(ADMIN_ACCESS, 'file', '/papers/inbox/sub/a', 'text', { attrs: { kind: 'text' } });
    const files = async function* () {
      yield { type: 'file' as const, path: 'deep/b', bytes: new Uint8Array(1), mode: 0o755 };
    };
    await vfs.writeTree(ADMIN_ACCESS, '/papers/inbox', files());
    const listOf = async (at: string) => (await vfs.get(ADMIN_ACCESS, at)).attrs[VISITOR_ATTRS_ATTR];
    for (const at of ['sub', 'sub/a', 'deep/b']) assertEquals(await listOf(`/papers/inbox/${at}`), ['title'], at);
    assertEquals(await listOf('/papers/inbox/sub/a/text'), undefined);
    await vfs.create(ADMIN_ACCESS, 'file', '/papers', 'moved', { attrs: { takenAt: '2025' } });
    await vfs.create(ADMIN_ACCESS, 'file', '/papers', 'too', {});
    await vfs.rename(ADMIN_ACCESS, '/papers', 'moved', '/papers/inbox', 'moved');
    await vfs.renameMany(ADMIN_ACCESS, [{ from: '/papers/too', to: '/papers/inbox/too' }]);
    for (const at of ['moved', 'too']) assertEquals(await listOf(`/papers/inbox/${at}`), ['title'], at);
    // Its capture time is what it is, by which a shared album lists it.
    await vfs.update(ADMIN_ACCESS, '/papers/inbox/moved', { props: { acl } });
    assertEquals((await vfs.query(LINK, { orderBy: { ref: 'takenAt', dir: 'asc' }, limit: 5 })).map((entry) => entry.absPath), ['/papers/inbox/moved']);
  });

  await step('an event tells a visitor neither what it says nor what it said', async () => {
    const events: NodeEvent[] = [];
    const subscriptions = await Promise.all([LINK, MEMBER].map((access) => vfs.subscribe(() => access, (event) => void events.push(event), { pathPrefix: path })));
    await vfs.update(ADMIN_ACCESS, path, { attrs: { note: 'changed' } });
    for (const subscription of subscriptions) await subscription.unsubscribe();
    assertEquals(events.map((event) => [event.node.attrs.note, event.previousNode?.attrs.note]), [[undefined, undefined], ['changed', 'ours']]);
  });
};
