/**
 * `mod setup` keeps a module's `etc/` files in `/etc` at the module's version for as long as nobody
 * changes them there: a copy as setup left it, or as `etcVersions` lists it, is replaced, and one
 * changed by hand is left, with a warning when the module has a newer one.
 */

import { assertEquals, assertStringIncludes } from '@std/assert';
import { ADMIN_ACCESS } from '../../../../lib/access/mod.ts';
import { createSha256 } from '../../../../lib/hash/mod.ts';
import { createTestContext, type ShellClient } from '../../../../testing/mod.ts';

const testCtx = createTestContext();

const sum = (text: string): string => {
  const hash = createSha256();
  hash.update(new TextEncoder().encode(text));
  return hash.hex();
};

Deno.test({ name: 'mod setup installs, updates and leaves etc/ files', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const { vfs } = await testCtx.setup();
  const client: ShellClient = await testCtx.server.createShellClient();
  const id = crypto.randomUUID().slice(0, 8);
  const name = `etc-${id}`;
  const file = `${name}.md`;
  const dest = `/etc/${file}`;
  const record = `/etc/modules/${name}.etc`;

  const run = async (command: string) => {
    const result = await client.exec(command, { json: false });
    assertEquals(result.success, true, `${command}: ${result.error}`);
    return result;
  };
  const manifest = (extra: Record<string, unknown> = {}) => run(`echo '${JSON.stringify({ name, version: '1.0.0', ...extra })}' > $MOD_PATH/${name}/mod.json`);
  const ship = (text: string) => run(`echo '${text}' > $MOD_PATH/${name}/etc/${file}`);
  const installed = async () => `${(await run(`cat ${dest}`)).data}`.trim();
  /** The warnings of a setup about the file. */
  const setup = async () => `${(await run(`mod-setup ${name} 2>&1`)).data}`.split('\n').filter((line) => line.startsWith('mod setup:') && line.includes(dest));

  try {
    await run(`mkdir -p $MOD_PATH/${name}/etc`);
    await manifest();

    await t.step('a file not there is copied, and its version recorded', async () => {
      await ship('one');
      assertEquals(await setup(), []);
      assertEquals(await installed(), 'one');
      assertEquals(`${(await run(`cat ${record}`)).data}`.trim(), `${sum('one\n')}  ${file}`);
    });

    await t.step('one nobody changed follows the module, keeping its mode', async () => {
      await run(`chmod 600 ${dest}`);
      await ship('two');
      assertEquals(await setup(), []);
      assertEquals(await installed(), 'two');
      assertEquals(((await vfs.get(ADMIN_ACCESS, dest)).props.mode ?? 0) & 0o777, 0o600);
    });

    await t.step('one changed here is left, without a word while the module has nothing newer', async () => {
      await run(`echo 'mine' > ${dest}`);
      assertEquals(await setup(), []);
      assertEquals(await installed(), 'mine');
    });

    await t.step('one changed here is left with a warning once the module has another', async () => {
      await ship('three');
      const warnings = await setup();
      assertEquals(warnings.length, 1);
      assertStringIncludes(warnings[0], 'has been changed here and is left as it is');
      assertEquals(await installed(), 'mine');
    });

    await t.step('an earlier version put back by hand is a change too', async () => {
      await manifest({ etcVersions: { [file]: [sum('one\n')] } });
      await run(`echo 'one' > ${dest}`);
      assertEquals((await setup()).length, 1);
      assertEquals(await installed(), 'one');
    });

    await t.step('without a record, a version the manifest lists is replaced', async () => {
      await run(`rm ${record}`);
      assertEquals(await setup(), []);
      assertEquals(await installed(), 'three');
    });

    await t.step('without a record, any other is left with a warning', async () => {
      await run(`rm ${record} && echo 'unknown' > ${dest}`);
      assertEquals((await setup()).length, 1);
      assertEquals(await installed(), 'unknown');
    });

    await t.step('one made the same as the module has it follows it again', async () => {
      await run(`cp $MOD_PATH/${name}/etc/${file} ${dest}`);
      assertEquals(await setup(), []);
      await ship('four');
      assertEquals(await setup(), []);
      assertEquals(await installed(), 'four');
    });
  } finally {
    await testCtx.teardown();
  }
});
