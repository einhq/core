/**
 * What a shell does when a settings file cannot be read for the moment, as when the database does not
 * answer: an open one goes on with the settings it has, a new one with those it could read, and either
 * reads them all again before its next command. A file test outside of it fails and is not false.
 */

import { assertEquals, assertStringIncludes } from '@std/assert';
import type { UserEntry } from '../../../lib/api/users.ts';
import { ResourceNotFoundError } from '../../../registries/types.ts';
import { SystemTestHarness } from '../../../testing/mod.ts';
import { InteractiveShell } from '../interactive-shell.ts';

const ANNA = { username: 'anna', password: 'secret' };
const LOST = new Error('connection terminated');

type Method = 'get' | 'open' | 'children' | 'exists';

Deno.test({
  name: 'a shell whose settings files cannot be read',
  sanitizeResources: false,
  sanitizeOps: false,
}, async (t) => {
  const harness = new SystemTestHarness({ boot: true, ssh: true });
  const { vfs, cem, bufferManager } = await harness.start();
  const admin = await harness.createShellClient();
  let shell!: InteractiveShell;

  /** Run `fn` while every `method` of `path` rejects with `error`. */
  const failing = async <T>(method: Method, path: string, fn: () => Promise<T>, error: Error = LOST): Promise<T> => {
    const target = vfs as unknown as Record<Method, (...args: unknown[]) => Promise<unknown>>;
    const original = target[method];
    target[method] = (...args) => args[1] === path ? Promise.reject(error) : original.apply(vfs, args);
    try {
      return await fn();
    } finally {
      target[method] = original;
    }
  };

  const signIn = async (): Promise<InteractiveShell> => {
    const anna = (await admin.execJson<UserEntry[]>('user-list')).find((user) => user.username === 'anna')!;
    const { sessionPath } = await harness.createHttpSession({ uid: anna.uid, gid: anna.gid, gids: [anna.gid] });
    return new InteractiveShell({ vfs, cem, bufferManager, sessionPath, env: { USERS_PATH: '/etc/users' }, settingsFromFiles: true });
  };
  const env = (key: string) => shell.getEnv()[key];

  try {
    await admin.exec('user-create anna && user-passwd anna --new-password secret && group-create friends && group-add-member friends anna');
    await admin.exec('mkdir -p /etc/config.d /etc/bashrc.d');
    await admin.exec('echo "export CFG_FROM_MODULE=\'module\'" > /etc/config.d/example');
    await admin.exec('echo "export FROM_GROUP=\'group\'" > /etc/bashrc.d/friends');
    await admin.exec('echo "export CFG_FROM_DEPLOYMENT=\'deployment\'" >> /etc/environment');
    await harness.runSSH('echo "export CFG_FROM_USER=\'user\'" > ~/.config', ANNA);
    await admin.exec('config set CFG_LANGUAGE sv');
    shell = await signIn();
    await shell.open();
    await shell.login('anna', 'secret');

    const ALL = { CFG_LANGUAGE: 'sv', CFG_FROM_MODULE: 'module', CFG_FROM_DEPLOYMENT: 'deployment', CFG_FROM_USER: 'user', FROM_GROUP: 'group' };
    const seen = () => Object.fromEntries(Object.keys(ALL).map((key) => [key, env(key)]));
    assertEquals(seen(), ALL);

    const FAILURES: [Method, string][] = [
      ['get', '/etc/config'],
      ['open', '/etc/config'],
      ['get', '/etc/environment'],
      ['children', '/etc/config.d'],
      ['get', '/etc/config.d/example'],
      ['open', '/etc/config.d/example'],
      ['get', '/home/anna/.config'],
      ['open', '/home/anna/.config'],
      ['exists', '/etc/bashrc'],
      ['open', '/etc/bashrc'],
      ['children', '/etc/bashrc.d'],
      ['open', '/etc/bashrc.d/friends'],
    ];

    for (const [method, path] of FAILURES) {
      await t.step(`an open one keeps its settings while ${method} of ${path} fails, and has the new ones after`, async () => {
        await admin.exec('config set CFG_LANGUAGE en');
        await failing(method, path, async () => {
          await shell.runAndCapture('true');
          assertEquals(seen(), ALL);
          await shell.runAndCapture('true');
          assertEquals(seen(), ALL);
        });
        await shell.runAndCapture('true');
        assertEquals(seen(), { ...ALL, CFG_LANGUAGE: 'en' });
        await admin.exec('config set CFG_LANGUAGE sv');
        await shell.runAndCapture('true');
        assertEquals(seen(), ALL);
      });
    }

    await t.step('one opened meanwhile has what could be read, and the rest before its next command', async () => {
      const opened = await signIn();
      try {
        await failing('get', '/etc/config', () => opened.open());
        assertEquals([opened.getEnv().CFG_LANGUAGE, opened.getEnv().CFG_FROM_MODULE], [undefined, 'module']);
        await opened.runAndCapture('true');
        assertEquals(opened.getEnv().CFG_LANGUAGE, 'sv');
      } finally {
        await opened.close();
      }
    });

    await t.step("one that signs out meanwhile keeps none of the account's own", async () => {
      await failing('get', '/etc/config', () => shell.logout());
      assertEquals([env('CFG_FROM_USER'), env('FROM_GROUP'), env('CFG_FROM_MODULE')], [undefined, 'group', 'module']);
      await shell.login('anna', 'secret');
      assertEquals(seen(), ALL);
    });

    await t.step("a module's file whose content is lost is left out", async () => {
      await failing('open', '/etc/config.d/example', async () => {
        await admin.exec('config set CFG_LANGUAGE en');
        await shell.runAndCapture('true');
        assertEquals([env('CFG_LANGUAGE'), env('CFG_FROM_MODULE')], ['en', undefined]);
      }, new ResourceNotFoundError('example'));
      await admin.exec('config set CFG_LANGUAGE sv');
      await shell.runAndCapture('true');
      assertEquals(seen(), ALL);
    });

    await t.step("the account's own file whose content is lost does not keep the others' settings away", async () => {
      await failing('open', '/home/anna/.config', async () => {
        for (const language of ['en', 'sv', 'en']) {
          await admin.exec(`config set CFG_LANGUAGE ${language}`);
          await shell.runAndCapture('true');
          assertEquals([env('CFG_LANGUAGE'), env('CFG_FROM_USER')], [language, undefined]);
        }
      }, new ResourceNotFoundError('.config'));
      await admin.exec('config set CFG_LANGUAGE sv');
      await shell.runAndCapture('true');
      assertEquals(seen(), ALL);
    });

    await t.step("one that signs in as another keeps nothing of the last account's when sourcing breaks off", async () => {
      await admin.exec('user-create ben && user-passwd ben --new-password secret');
      const { executor } = shell as unknown as { executor: { execute(script: string, ctx: unknown): Promise<number> } };
      const execute = executor.execute;
      executor.execute = (script, ctx) => script === 'source "/etc/bashrc"' ? Promise.reject(LOST) : execute.call(executor, script, ctx);
      try {
        await shell.login('ben', 'secret');
      } finally {
        executor.execute = execute;
      }
      assertEquals([env('CFG_FROM_USER'), env('CFG_LANGUAGE')], [undefined, undefined]);
      await shell.runAndCapture('true');
      assertEquals([env('CFG_FROM_USER'), env('CFG_LANGUAGE')], [undefined, 'sv']);
      await shell.login('anna', 'secret');
      assertEquals(seen(), ALL);
    });

    await t.step('a file elsewhere that the setup asks for does not hold the settings back', async () => {
      await harness.runSSH("echo '[ -r /tmp/elsewhere ] && source /tmp/elsewhere' >> ~/.config", ANNA);
      await failing('get', '/tmp/elsewhere', async () => {
        await admin.exec('config set CFG_LANGUAGE en');
        await shell.runAndCapture('true');
        assertEquals(env('CFG_LANGUAGE'), 'en');
      });
    });

    await t.step('a file test whose lookup fails is an error, and one of what is not there is false', async () => {
      const script = '[ -e /tmp/x ]; echo "st=$?"; [ -e /etc/config/below ]; echo "st=$?"';
      const { stdout, stderr } = await failing('exists', '/tmp/x', () => shell.runAndCapture(script));
      assertEquals(stdout, 'st=2\nst=1\n');
      assertStringIncludes(stderr, 'connection terminated');
      assertEquals((await shell.runAndCapture(script)).stdout, 'st=1\nst=1\n');
    });

    await t.step('[[ ]] and cd fail alone too, and the script goes on', async () => {
      const script = '[[ ! -e /tmp/x ]]; echo "st=$?"; cd /tmp/x; echo "st=$?"';
      assertEquals((await failing('exists', '/tmp/x', () => shell.runAndCapture(script))).stdout, 'st=2\nst=1\n');
    });
  } finally {
    await shell?.close();
    admin.close();
    await harness.stop();
  }
});
