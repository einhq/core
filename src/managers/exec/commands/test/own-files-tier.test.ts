/**
 * The files EiN makes for itself are kept off the safe tier: what boot and a shell make in `/etc` is in
 * the database, a detached job's record is on the volatile tier, and core's repairs move those an
 * earlier release left there.
 */

import { assertEquals, assertMatch } from '@std/assert';
import { ADMIN_ACCESS } from '../../../../lib/access/mod.ts';
import { CORE_REPAIRS } from '../../../../lib/repairs/mod.ts';
import { pgTest, pgTestContext } from '../../../../testing/gates.ts';
import { createTestContext, testCommands } from '../../../../testing/mod.ts';
import { NODE_TYPE_FILE } from '../../../../vfs/types/file.ts';

const fileRoot = await Deno.makeTempDir({ prefix: 'ein-own-' });
const testCtx = createTestContext({ boot: true, fileRoot });

Deno.test({ name: "the tiers of EiN's own files", sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const { vfs } = await testCtx.setup();
  const client = await testCtx.server.createShellClient();
  const cmd = testCommands(client);
  const tiersIn = async (path: string) =>
    Object.fromEntries((await vfs.query(ADMIN_ACCESS, { types: [NODE_TYPE_FILE], within: path, limit: 1000 })).map(({ absPath, node }) => [absPath, node.props.tier]));
  const repair = (id: string) => CORE_REPAIRS.find((declared) => declared.id === id)!.command;

  await t.step('boot makes its files in /etc in the database', async () => {
    const tiers = await tiersIn('/etc');
    assertEquals(['bashrc', 'frozen-uploads', 'layout'].map((name) => tiers[`/etc/${name}`]), ['db', 'db', 'db']);
    assertEquals(Object.entries(tiers).filter(([, tier]) => tier !== 'db'), []);
    assertMatch(await client.execString('cat /etc/bashrc'), /source \/etc\/layout/);
  });

  await t.step('and so does a shell, which writes, appends to and replaces them as any file', async () => {
    await cmd.shouldSucceed('echo one > /etc/mine && echo two >> /etc/mine && cp /etc/mine /etc/other && echo three > /etc/mine');
    assertEquals([await client.execString('cat /etc/mine'), await client.execString('cat /etc/other')].map((text) => text.trim()), ['three', 'one\ntwo']);
    const tiers = await tiersIn('/etc');
    assertEquals([tiers['/etc/mine'], tiers['/etc/other']], ['db', 'db']);
  });

  await t.step("a detached job's record is on the volatile tier", async () => {
    await cmd.shouldSucceed('nohup echo done');
    const tiers = Object.values(await tiersIn('/var/logs/jobs'));
    assertEquals([tiers.length, new Set(tiers)], [3, new Set(['volatile'])]);
  });

  await t.step('the repairs move what an earlier release left, and find nothing the second time', async () => {
    await cmd.shouldSucceed('mknode -t file /etc/old --tier safe && echo old > /etc/old && mknode -t file /var/cache/ui/old.js --tier safe && echo js > /var/cache/ui/old.js');
    for (const id of ['etc-tier', 'ui-tier']) await cmd.shouldSucceed(repair(id));
    // Everyone's browser loads what is in it.
    assertEquals((await vfs.get(ADMIN_ACCESS, '/var/cache/ui')).props.mode & 0o777, 0o755);
    assertEquals([(await tiersIn('/etc'))['/etc/old'], (await tiersIn('/var/cache/ui'))['/var/cache/ui/old.js']], ['db', 'volatile']);
    assertEquals([await client.execString('cat /etc/old'), await client.execString('cat /var/cache/ui/old.js')].map((text) => text.trim()), ['old', 'js']);
    for (const id of ['etc-tier', 'ui-tier']) assertMatch(await client.execString(`JSON_OUTPUT=0 ${repair(id)}`), / 0 moved to/);
  });
});

pgTest('a file in /etc is written, appended to, copied and edited in the database', async () => {
  const pg = pgTestContext();
  const pgCtx = createTestContext({ boot: true, pg: { pool: pg.pool, prefix: pg.prefix } });
  try {
    await pgCtx.setup();
    const client = await pgCtx.server.createShellClient();
    await testCommands(client).shouldSucceed(
      "echo one > /etc/mine && echo two >> /etc/mine && cp /etc/mine /etc/other && sed -i 's/two/three/' /etc/other && echo four > /etc/mine",
    );
    assertEquals([await client.execString('cat /etc/mine'), await client.execString('cat /etc/other')].map((text) => text.trim()), ['four', 'one\nthree']);
    assertMatch(await client.execString('cat /etc/bashrc'), /source \/etc\/layout/);
    const { rows } = await pg.pool.query(`SELECT count(*)::int AS count FROM ${pg.prefix}_blobs`);
    assertEquals(rows[0].count >= 5, true);
  } finally {
    await pgCtx.teardown();
    await pg.teardown();
  }
});
