/**
 * Finding an external command on `$PATH`.
 *
 * The lookup is memoised for core's and the modules' directories, and still has to give the answers
 * an un-memoised scan would; and it tells a caller nothing of a directory closed to them. Both are
 * checked through the shell where a command shows it, and on the lookup itself where only that does.
 */

import { BIN_PATH, CORE_BIN_PATH, MOD_PATH } from '../../../lib/paths.ts';
import { assertEquals, assertMatch, assertStringIncludes } from '@std/assert';
import { type Access, ADMIN_ACCESS } from '../../../lib/access/mod.ts';
import { SystemTestHarness } from '../../../testing/mod.ts';
import { clearCommandLookupCache, commandsNamed, lookupCommandPath } from '../command-lookup.ts';

const harness = new SystemTestHarness({ ssh: false, boot: true });

Deno.test({
  name: 'command lookup on $PATH',
  sanitizeResources: false,
  sanitizeOps: false,
}, async (t) => {
  const { vfs } = await harness.start();
  const client = await harness.createShellClient();

  /** A shell script bin at `path`, executable, echoing `line`. */
  const writeBin = async (path: string, line: string): Promise<void> => {
    await client.exec(`echo 'echo ${line}' > ${path}`);
    await client.exec(`chmod 755 ${path}`);
  };

  // Two directories holding a command of the same name, so PATH order is observable.
  await client.exec('mkdir -p /opt/first');
  await client.exec('mkdir -p /opt/second');
  await writeBin('/opt/second/shared-cmd', 'from-second');
  await writeBin('/opt/second/second-only', 'only-in-second');

  const withPath = (script: string) => `export PATH="$PATH:/opt/missing:/opt/first:/opt/second" && ${script}`;

  await t.step('a PATH entry that does not exist is skipped, not fatal', async () => {
    // /opt/missing is never created: a PATH entry with no directory behind it is skipped.
    const out = await client.execString(withPath('second-only'));
    assertEquals(out.trim(), 'only-in-second');
  });

  await t.step('the first PATH entry holding the name wins', async () => {
    assertEquals((await client.execString(withPath('shared-cmd'))).trim(), 'from-second');

    await writeBin('/opt/first/shared-cmd', 'from-first');

    assertEquals((await client.execString(withPath('shared-cmd'))).trim(), 'from-first');
  });

  await t.step('a name on no PATH entry is reported not found, with status 127', async () => {
    const result = await client.exec(withPath('definitely-not-a-command'));
    assertStringIncludes(JSON.stringify(result), 'not found');
    assertMatch(await client.execString(withPath('definitely-not-a-command 2>&1; echo "st=$?"')), /not found\nst=127\n$/);
  });

  await t.step('a command added to a shared directory after a negative answer is found once the cache is cleared', async () => {
    // The staleness the TTL bounds, made deterministic: a miss is memoised too, so a bin that
    // appears afterwards is invisible until the entry expires or something drops it.
    const bin = `${MOD_PATH}/late/bin`;
    clearCommandLookupCache();
    assertEquals(await lookupCommandPath(vfs, ADMIN_ACCESS, bin, 'late-cmd'), undefined);

    await client.exec(`mkdir -p ${bin}`);
    await writeBin(`${bin}/late-cmd`, 'arrived');
    assertEquals(await lookupCommandPath(vfs, ADMIN_ACCESS, bin, 'late-cmd'), undefined);
    clearCommandLookupCache();

    assertEquals((await client.execString(`export PATH="$PATH:${bin}" && late-cmd`)).trim(), 'arrived');
  });

  await t.step('$PATH is part of the key, so two shells do not share an answer', async () => {
    assertEquals(await lookupCommandPath(vfs, ADMIN_ACCESS, `${BIN_PATH}:${MOD_PATH}/late/bin`, 'late-cmd'), `${MOD_PATH}/late/bin/late-cmd`);
    assertEquals(await lookupCommandPath(vfs, ADMIN_ACCESS, BIN_PATH, 'late-cmd'), undefined);
    assertEquals(await lookupCommandPath(vfs, ADMIN_ACCESS, '/opt/first:/opt/second', 'shared-cmd'), '/opt/first/shared-cmd');
    assertEquals(await lookupCommandPath(vfs, ADMIN_ACCESS, BIN_PATH, 'shared-cmd'), undefined);
  });

  await t.step('a core command runs when named by its absolute path', async () => {
    // A command node named by absolute path runs: the registry is keyed by name, not path.
    const out = await client.execString(`${BIN_PATH}/uuid`);
    assertEquals(/^[0-9a-f-]{36}$/.test(out.trim()), true, out);
  });

  const member: Access = { uid: 4321, gid: 4321, gids: [4321] };

  await t.step('a PATH directory closed to the caller tells nothing of what it holds', async () => {
    await client.execString(
      'mkdir -p /opt/closed /opt/open && chmod 755 /opt/open && chmod 700 /opt/closed && user-create eve && user-passwd eve --new-password hunter2',
    );
    for (const path of ['/opt/closed/hush-one', '/opt/closed/hush-both', '/opt/open/hush-both', '/opt/open/hush-two']) await writeBin(path, path);

    const eve = await harness.createShellClient({ username: 'eve', password: 'hunter2' });
    const ask = async (shell: typeof client, script: string) => (await shell.execString(`export PATH="/opt/closed:/opt/open:$PATH"; ${script}`)).trim();
    try {
      assertEquals(await ask(client, 'type hush-one'), 'hush-one is /opt/closed/hush-one');
      assertEquals(await ask(client, 'command -v hush-both'), '/opt/closed/hush-both');

      // The same answers for a name that is there as for one that is not, also right after the administrator asked.
      for (const probe of ['type NAME 2>&1', 'command -v NAME 2>&1', 'hash NAME 2>&1', 'NAME 2>&1']) {
        const [there, missing] = await Promise.all(['hush-one', 'hush-nil'].map((name) => ask(eve, `${probe.replace('NAME', name)}; echo "st=$?"`)));
        assertEquals(there.replaceAll('hush-one', 'NAME'), missing.replaceAll('hush-nil', 'NAME'), probe);
        assertMatch(there, /st=(1|127)$/, probe);
      }

      // A closed directory is passed over for a later one that holds the name.
      assertEquals(await ask(eve, 'command -v hush-both'), '/opt/open/hush-both');
      assertEquals(await ask(eve, 'hush-both'), '/opt/open/hush-both');
    } finally {
      eve.close();
    }
  });

  await t.step('commandsNamed lists only what the caller may', async () => {
    const path = `${BIN_PATH}:/opt/closed:/opt/open`;
    assertEquals(await commandsNamed(vfs, ADMIN_ACCESS, path, 'hush-'), ['hush-both', 'hush-one', 'hush-two']);
    assertEquals(await commandsNamed(vfs, member, path, 'hush-'), ['hush-both', 'hush-two']);
  });

  await t.step("a path out of a module's bin directory, or in the name, is not read as the administrator", async () => {
    for (const dir of [`${MOD_PATH}/none/bin/../../../../opt/closed`, `${BIN_PATH}/../../opt/closed`, '//opt/closed']) {
      assertEquals(await lookupCommandPath(vfs, member, dir, 'hush-one'), undefined, dir);
      assertEquals(await commandsNamed(vfs, member, dir, 'hush-'), [], dir);
    }
    assertEquals(await lookupCommandPath(vfs, member, BIN_PATH, '../../opt/closed/hush-one'), undefined);
  });

  await t.step("a directory of the caller's own is read anew each time, and keeps its place among the shared ones", async () => {
    const path = `${BIN_PATH}:/opt/open:${CORE_BIN_PATH}`;
    assertEquals(await lookupCommandPath(vfs, member, path, 'hush-new'), undefined);
    await writeBin('/opt/open/hush-new', 'new');
    assertEquals(await lookupCommandPath(vfs, member, path, 'hush-new'), '/opt/open/hush-new');
    // `uuid` is core's, in the first directory; the same name in a later one does not hide it.
    await writeBin('/opt/open/uuid', 'mine');
    assertEquals(await lookupCommandPath(vfs, member, path, 'uuid'), `${BIN_PATH}/uuid`);
    assertEquals(await lookupCommandPath(vfs, member, `/opt/open:${BIN_PATH}`, 'uuid'), '/opt/open/uuid');
  });

  client.close();
  await harness.stop();
});
