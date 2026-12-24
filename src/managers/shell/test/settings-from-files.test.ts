/**
 * A shell the running servers open takes its settings from the files, not from what the servers
 * started with: a setting cleared since is in no new session, over SSH or from the Web UI, nor in a
 * line of `runas` or `show-as`, and what the servers' own account chose for itself is in nobody
 * else's.
 */

import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { ADMIN_ACCESS } from '../../../lib/access/mod.ts';
import type { UserEntry } from '../../../lib/api/users.ts';
import { withoutSettings } from '../../../lib/config/mod.ts';
import { FakeForge, moduleFiles } from '../../../testing/fake-forge.ts';
import { PATIENCE_MS } from '../../../testing/patience.ts';
import { SystemTestHarness } from '../../../testing/mod.ts';
import { InteractiveShell } from '../interactive-shell.ts';

/** The settings the servers started with: the system's, one of no module there is, and their account's own. */
const STARTED_WITH = {
  CFG_SESSION_MAX_AGE_SEC: '4321',
  CFG_NO_LONGER_DECLARED: 'old',
  CFG_USER_DEFAULT_ACCESS: 'private',
  HISTSIZE: '77',
};
const KEYS = Object.keys(STARTED_WITH);
const SHOW = `echo "${KEYS.map((key) => `\${${key}:-unset}`).join(' ')}"`;
/** None of them; `/etc/bashrc` itself gives HISTSIZE its default. */
const NONE = 'unset unset unset 1000';
const ANNA = { username: 'anna', password: 'secret' };

Deno.test('withoutSettings leaves out every setting and nothing else', () => {
  assertEquals(withoutSettings({ ...STARTED_WITH, PATH: '/bin', HISTFILE: '/x' }), { PATH: '/bin', HISTFILE: '/x' });
});

Deno.test({
  name: 'a session takes its settings from the files, not from what the servers started with',
  sanitizeResources: false,
  sanitizeOps: false,
}, async (t) => {
  // The harness gives its servers `env`, as a service's shell gives them its environment.
  const harness = new SystemTestHarness({ boot: true, ssh: true, env: STARTED_WITH });
  const { vfs, cem, bufferManager } = await harness.start();
  const admin = await harness.createShellClient();

  try {
    await admin.exec('user-create anna && user-passwd anna --new-password secret && group-create friends && group-add-member friends anna');
    const anna = (await admin.execJson<UserEntry[]>('user-list')).find((user) => user.username === 'anna');
    assert(anna);

    await t.step('one the files hold reaches a session', async () => {
      assertStringIncludes((await harness.runSSH(SHOW, ANNA)).stdout, '4321');
    });

    // From here on no file holds any of them; the servers run on with what they started with.
    await admin.exec("echo '#!bash' > /etc/environment");

    await t.step('over SSH', async () => {
      assertEquals((await harness.runSSH(SHOW, ANNA)).stdout.trim(), NONE);
      assertEquals((await harness.runSSH(SHOW)).stdout.trim(), NONE);
    });

    await t.step('from the Web UI, before and after signing in', async () => {
      const client = await harness.createShellClient(ANNA);
      try {
        assertEquals((await client.execString(SHOW)).trim(), NONE);
      } finally {
        client.close();
      }
    });

    await t.step("in a terminal, which keeps the servers' environment only as what it was launched with", async () => {
      const { sessionPath } = await harness.createHttpSession({ uid: anna.uid, gid: anna.gid, gids: [anna.gid] });
      const shell = new InteractiveShell({ vfs, cem, bufferManager, sessionPath, env: { ...STARTED_WITH, USERS_PATH: '/etc/users' }, settingsFromFiles: true });
      await shell.open();
      try {
        const env = shell.getEnv();
        assertEquals(KEYS.map((key) => env[key] ?? 'unset').join(' '), NONE);
        assertEquals(shell.launchEnv.CFG_SESSION_MAX_AGE_SEC, '4321');
      } finally {
        await shell.close();
      }
    });

    await t.step('in a line of runas and of show-as', async () => {
      assertEquals((await admin.execString(`runas anna '${SHOW}'`)).trim(), NONE);
      assertEquals((await harness.runSSH(`show-as friends '${SHOW}'`, ANNA)).stdout.trim(), NONE);
    });

    await t.step('an open one drops a setting nothing declares once no file holds it', async () => {
      const show = 'echo "${CFG_NO_LONGER_DECLARED:-unset}"';
      const client = await harness.createShellClient();
      try {
        await admin.exec('echo "export CFG_NO_LONGER_DECLARED=\'set\'" >> /etc/environment');
        assertEquals((await client.execString(show)).trim(), 'set');
        await admin.exec("echo '#!bash' > /etc/environment");
        assertEquals((await client.execString(show)).trim(), 'unset');
      } finally {
        client.close();
      }
    });

    await t.step('signing in never leaves a command beside it without the settings the files hold', async () => {
      await admin.exec('config set CFG_LANGUAGE sv');
      const { sessionPath } = await harness.createHttpSession({ uid: anna.uid, gid: anna.gid, gids: [anna.gid] });
      const shell = new InteractiveShell({ vfs, cem, bufferManager, sessionPath, env: { USERS_PATH: '/etc/users' }, settingsFromFiles: true });
      await shell.open();
      try {
        const seen = new Set<string | undefined>();
        let done = false;
        const signingIn = shell.login('anna', 'secret').finally(() => done = true);
        while (!done) {
          seen.add(shell.getEnv().CFG_LANGUAGE);
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        await signingIn;
        assertEquals([...seen], ['sv']);
      } finally {
        await shell.close();
        await admin.exec('config unset CFG_LANGUAGE');
      }
    });

    await t.step("an install has its own caller's settings, not those of the first there was", async () => {
      const forge = new FakeForge();
      forge.start();
      try {
        for (const name of ['first', 'second']) {
          await forge.publish('acme', `module-${name}`, {
            ...moduleFiles(name, '1.0.0', name),
            'setup.sh': `echo "\${CFG_NO_LONGER_DECLARED:-unset}" > /tmp/setup-${name}\n`,
          });
        }
        await admin.exec(`config set CFG_MODULE_SOURCES ${forge.url('acme')}`);
        await admin.execString('export CFG_NO_LONGER_DECLARED="of the caller"; mod install first');
        await admin.execString('unset CFG_NO_LONGER_DECLARED; mod install second');
        assertEquals((await admin.execString('cat /tmp/setup-first')).trim(), 'of the caller');
        assertEquals((await admin.execString('cat /tmp/setup-second')).trim(), 'unset');
      } finally {
        await admin.exec('config unset CFG_MODULE_SOURCES');
        await forge.stop();
      }
    });

    await t.step("an account's own setting is its own, and is gone from the next session once reset", async () => {
      assertEquals((await harness.runSSH('config set CFG_USER_DEFAULT_ACCESS everyone', ANNA)).code, 0);
      assertStringIncludes((await harness.runSSH(SHOW, ANNA)).stdout, 'everyone');
      assertEquals((await harness.runSSH(SHOW)).stdout.trim(), NONE);

      // Signing out leaves it behind in the shell signed out of, and a next account does not take it over.
      const { sessionPath } = await harness.createHttpSession({ uid: anna.uid, gid: anna.gid, gids: [anna.gid] });
      const shell = new InteractiveShell({ vfs, cem, bufferManager, sessionPath, env: { USERS_PATH: '/etc/users' }, settingsFromFiles: true });
      await shell.open();
      try {
        assertEquals(shell.getEnv().CFG_USER_DEFAULT_ACCESS, 'everyone');
        await shell.logout();
        assertEquals(shell.getEnv().CFG_USER_DEFAULT_ACCESS, undefined);
        await shell.login('anna', 'secret');
        assertEquals(shell.getEnv().CFG_USER_DEFAULT_ACCESS, 'everyone');
        await shell.login('admin', 'admin');
        assertEquals(shell.getEnv().CFG_USER_DEFAULT_ACCESS, undefined);

        // Nor when a command is still reading anna's again as the next account signs in.
        await shell.login('anna', 'secret');
        await harness.runSSH(`printf "export CFG_USER_DEFAULT_ACCESS='private'\\necho x > /tmp/reading\\nsleep 1\\n" > ~/.config`, ANNA);
        const reading = shell.runAndCapture('true');
        const deadline = Date.now() + PATIENCE_MS;
        while (!await vfs.exists(ADMIN_ACCESS, '/tmp/reading')) {
          assert(Date.now() < deadline, "anna's settings were never read again");
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        await shell.login('admin', 'admin');
        await reading;
        await shell.runAndCapture('true');
        assertEquals(shell.getEnv().CFG_USER_DEFAULT_ACCESS, undefined);
        await harness.runSSH(`echo "export CFG_USER_DEFAULT_ACCESS='everyone'" > ~/.config`, ANNA);
      } finally {
        await shell.close();
      }

      assertEquals((await harness.runSSH('config unset CFG_USER_DEFAULT_ACCESS', ANNA)).code, 0);
      assertEquals((await harness.runSSH(SHOW, ANNA)).stdout.trim(), NONE);
    });
  } finally {
    admin.close();
    await harness.stop();
  }
});
