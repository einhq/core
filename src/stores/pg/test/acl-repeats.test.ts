/**
 * PG tier: the node store's migration that leaves every stored access list one entry per grantee,
 * a grantee's repeats folded into its first entry with their bits added, and the lists without
 * repeats as they were. Gated by EIN_TEST_PG.
 */

import { assertEquals } from '@std/assert';
import type { ModeACL } from '../../../lib/mode/mod.ts';
import { pgTest, pgTestContext } from '../../../testing/gates.ts';
import type { NodeStore, Transaction } from '../../../vfs/mod.ts';
import { PgStore } from '../index.ts';

const inTx = async <T>(store: NodeStore, fn: (tx: Transaction) => Promise<T>): Promise<T> => {
  const tx = await store.beginTransaction();
  try {
    const result = await fn(tx);
    await tx.commit();
    return result;
  } catch (error) {
    await tx.rollback();
    throw error;
  }
};

pgTest("the node store merges a stored access list's repeated grantees", async () => {
  const ctx = pgTestContext();
  try {
    const store = new PgStore({ pgPool: ctx.pool, name: ctx.prefix });
    await store.initialize();

    // Written to the store directly, as lists were before the VFS merged them.
    const lists: Record<string, ModeACL[] | undefined> = {
      repeated: [{ gid: 1040, mode: 0o7 }, { gid: 1040, mode: 0o7 }, { uid: 5000, mode: 0o4 }, { gid: 1040, mode: 0o7 }, { uid: 5000, mode: 0o1 }],
      both: [{ uid: 5000, gid: 1040, mode: 0o4 }, { gid: 1040, mode: 0o2 }, { uid: 5000, gid: 1040, mode: 0o1 }],
      distinct: [{ gid: 1040, mode: 0o5 }, { uid: 1040, mode: 0o5 }],
      empty: [],
      none: undefined,
    };
    const ids = await inTx(store, async (tx) => {
      const ids: Record<string, string> = {};
      for (const [name, acl] of Object.entries(lists)) {
        const node = await store.createNode(0, 'directory', store.rootId, name, { mode: 0o750, uid: 5000, gid: 5000, ...(acl ? { acl } : {}) }, {}, tx);
        ids[name] = node.id;
      }
      return ids;
    });
    assertEquals((await store.getNode(ids.repeated)).props.acl?.length, 5);

    const migrateAgain = async () => {
      // The migrations before the merge, whatever comes after it.
      await ctx.pool.query(`UPDATE ${ctx.prefix}_schema SET version = 5 WHERE part = 'nodes'`);
      const again = new PgStore({ pgPool: ctx.pool, name: ctx.prefix });
      await again.initialize();
      const acls: Record<string, ModeACL[] | undefined> = {};
      for (const [name, id] of Object.entries(ids)) acls[name] = (await again.getNode(id)).props.acl ?? undefined;
      await again.dispose();
      return acls;
    };

    const expected = {
      repeated: [{ gid: 1040, mode: 0o7 }, { uid: 5000, mode: 0o5 }],
      both: [{ uid: 5000, gid: 1040, mode: 0o5 }, { gid: 1040, mode: 0o2 }],
      distinct: lists.distinct,
      empty: [],
      none: undefined,
    };
    assertEquals(await migrateAgain(), expected);
    // A list that holds no repeats is left as it is.
    assertEquals(await migrateAgain(), expected);

    await store.dispose();
  } finally {
    await ctx.teardown();
  }
});
