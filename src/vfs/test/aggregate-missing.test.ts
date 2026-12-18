/**
 * An aggregate group's `missing` key: a node without the attr counts under it instead of dropping
 * out, so one pass can group on attrs not every node has. The PostgreSQL store's counterpart is in
 * `stores/pg/test/pg-store.test.ts`.
 */

import { assertEquals, assertRejects } from '@std/assert';
import { ADMIN_ACCESS } from '../../lib/access/mod.ts';
import { createTestVfs } from '../../testing/test-vfs.ts';
import { mkdir } from './helpers.ts';

Deno.test('aggregate keeps a node without the attr under the missing key', async () => {
  const ctx = await createTestVfs();
  const { vfs } = ctx;
  try {
    await mkdir(vfs, ADMIN_ACCESS, '/', 'pile', 0o755);
    await vfs.create(ADMIN_ACCESS, 'file', '/pile', 'a.jpg', { attrs: { mimetype: 'image/jpeg', takenAt: '2011-07-02T10:00:00' } });
    await vfs.create(ADMIN_ACCESS, 'file', '/pile', 'b.jpg', { attrs: { mimetype: 'image/jpeg', takenAt: '2011-07-02T18:00:00' } });
    await vfs.create(ADMIN_ACCESS, 'file', '/pile', 'scan.jpg', { attrs: { mimetype: 'image/jpeg' } });
    await vfs.create(ADMIN_ACCESS, 'file', '/pile', 'blob', { attrs: {} });

    const buckets = await vfs.aggregate(ADMIN_ACCESS, {
      within: '/pile',
      types: ['file'],
      group: [{ column: 'type' }, { ref: 'mimetype', missing: '' }, { ref: 'takenAt', prefixLength: 10, missing: '' }],
    });
    assertEquals(
      buckets.map((bucket) => [...bucket.key, bucket.count]).sort(),
      [
        ['file', '', '', 1],
        ['file', 'image/jpeg', '', 1],
        ['file', 'image/jpeg', '2011-07-02', 2],
      ].sort(),
    );

    // Without it the node drops out, as before.
    const dated = await vfs.aggregate(ADMIN_ACCESS, { within: '/pile', types: ['file'], group: [{ ref: 'takenAt', prefixLength: 10 }] });
    assertEquals(dated.map((bucket) => [...bucket.key, bucket.count]), [['2011-07-02', 2]]);

    await assertRejects(() => vfs.aggregate(ADMIN_ACCESS, { group: [{ ref: 'labels', each: true, missing: '' }] }));
  } finally {
    await ctx.dispose();
  }
});
