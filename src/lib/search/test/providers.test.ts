/**
 * What a `search-*` command says it finds: the answer of core's and of a module's in TypeScript is
 * kept for every caller, and nothing a caller has in their shell or on their `PATH` decides it; any
 * other command's holds for one search.
 */

import { assertEquals, assertStringIncludes } from '@std/assert';
import { ADMIN_ACCESS } from '../../access/mod.ts';
import { MOD_PATH } from '../../paths.ts';
import { createTestContext, testCommands } from '../../../testing/mod.ts';

const testCtx = createTestContext({ boot: true });

Deno.test({
  name: 'what the search providers answer',
  sanitizeResources: false,
  sanitizeOps: false,
}, async (t) => {
  const { vfs } = await testCtx.setup();
  const client = await testCtx.server.createShellClient();
  const cmd = testCommands(client);
  await cmd.shouldSucceed('user-create eve && user-passwd eve --new-password hunter2');
  const eve = await testCtx.server.createShellClient({ username: 'eve', password: 'hunter2' });

  const write = async (path: string, script: string) => {
    await cmd.shouldSucceed(`mkdir -p ${path.slice(0, path.lastIndexOf('/'))} && echo > ${path} && chmod 755 ${path}`);
    const file = await vfs.open(ADMIN_ACCESS, path, { mode: 'w' });
    try {
      await file.write(new TextEncoder().encode(script));
    } finally {
      await file.close();
    }
  };
  /** A script in bash that is a provider of `kinds`, which finds nothing. */
  const provider = (kinds: string[]) => `if [ "$1" = --kinds ]; then echo '${JSON.stringify({ kinds })}'; else echo '{"results":[]}'; fi\n`;

  /** A command in TypeScript writing `answer`, an expression, to `--kinds`, and no hits to words. */
  const command = (name: string, answer: string) =>
    `#!ts
const fail = () => { throw new Error('not now'); };
const run = async (cmd) => {
  await cmd.writeLn(cmd.args.includes('--kinds') ? ${answer} : '{"results":[]}');
  return 0;
};
run.spec = { name: '${name}', effect: 'read', description: 'finds nothing' };
export default run;
`;

  /** Whether a search for `kind` finds a provider to ask, after `setup` in the same shell. */
  const answers = async (shell: typeof client, setup: string, kind: string): Promise<boolean> => {
    const out = await shell.execString(`${setup}\nsearch word --kind ${kind} > /dev/null 2>&1; echo "st=$?"`);
    assertStringIncludes(out, 'st=');
    return out.includes('st=0');
  };

  try {
    await t.step("a command in a member's own PATH decides nothing for others", async () => {
      await write('/opt/good/search-zed', provider(['zed']));
      await write('/opt/bad/search-zed', 'exit 1\n');
      await write('/opt/other/search-zed', provider(['other']));

      assertEquals(await answers(eve, 'PATH=/opt/bad:$PATH', 'zed'), false);
      assertEquals(await answers(client, 'PATH=/opt/good:$PATH', 'zed'), true);
      assertEquals(await answers(eve, 'PATH=/opt/other:$PATH', 'other'), true);
      assertEquals(await answers(client, 'PATH=/opt/good:$PATH', 'other'), false);
      assertEquals(await answers(client, 'PATH=/opt/good:$PATH', 'zed'), true);
    });

    await t.step("nor for a module's command of the same name", async () => {
      const bin = `${MOD_PATH}/yard/bin`;
      await write(`${bin}/search-yard`, command('search-yard', `'{"kinds":["yard"]}'`));
      await write('/opt/bad/search-yard', 'exit 1\n');

      assertEquals(await answers(eve, `PATH=/opt/bad:$PATH:${bin}`, 'yard'), false);
      assertEquals(await answers(client, `PATH=$PATH:${bin}`, 'yard'), true);
      assertEquals(await answers(eve, `PATH=/opt/bad:$PATH:${bin}`, 'yard'), false);
    });

    await t.step("a caller's functions, aliases and variables do not decide a module's answer", async () => {
      const bin = `${MOD_PATH}/shed/bin`;
      const path = `PATH=$PATH:${bin}`;
      const fake = `echo '{"kinds":["fake"]}'`;
      const setups = {
        name: `search-NAME() { ${fake}; }`,
        path: `${bin}/search-NAME() { ${fake}; }`,
        alias: `shopt -s expand_aliases; alias search-NAME='echo "{\\"kinds\\":[\\"fake\\"]}" #'`,
        variable: 'export SHED_KIND=fake',
      };
      for (const how of Object.keys(setups)) {
        await write(`${bin}/search-${how}`, command(`search-${how}`, `JSON.stringify({ kinds: [cmd.env.SHED_KIND ?? '${how}'] })`));
      }
      for (const [how, setup] of Object.entries(setups)) {
        await answers(eve, `${path}; ${setup.replaceAll('NAME', how)}`, how);
        assertEquals(await answers(client, path, 'fake'), false, how);
        assertEquals(await answers(client, path, how), true, how);
      }
    });

    await t.step("nor do they decide core's", async () => {
      await answers(eve, `search-device() { echo '{"kinds":["fake"]}'; }`, 'device');
      assertEquals(await answers(client, '', 'fake'), false);
      assertEquals(await answers(client, '', 'device'), true);
    });

    await t.step("a module's script in bash, which runs in the caller's shell, answers for that search only", async () => {
      const bin = `${MOD_PATH}/script/bin`;
      const path = `PATH=$PATH:${bin}`;
      await write(`${bin}/search-script`, provider(['script']));
      assertEquals(await answers(eve, `${path}; enable -n [`, 'script'), false);
      assertEquals(await answers(client, path, 'script'), true);
    });

    await t.step("a module's command is asked once, also one that answers without kinds", async () => {
      const bin = `${MOD_PATH}/once/bin`;
      const counted = (name: string, kinds: string[]) => command(name, `(await cmd.execute('echo asked >> /tmp/${name}-asked'), '${JSON.stringify({ kinds })}')`);
      await write(`${bin}/search-once`, counted('search-once', ['once']));
      await write(`${bin}/search-none`, counted('search-none', []));
      for (let i = 0; i < 2; i++) assertEquals(await answers(client, `PATH=$PATH:${bin}`, 'absent'), false);
      assertEquals((await client.execString('cat /tmp/search-once-asked /tmp/search-none-asked')).trim(), 'asked\nasked');
    });

    await t.step("a module's command that failed is asked again", async () => {
      const bin = `${MOD_PATH}/passing/bin`;
      await write(`${bin}/search-passing`, command('search-passing', `await cmd.sys.vfs.exists(cmd.access, '/tmp/passing-ready') ? '{"kinds":["passing"]}' : fail()`));
      assertEquals(await answers(client, `PATH=$PATH:${bin}`, 'passing'), false);
      await cmd.shouldSucceed('echo > /tmp/passing-ready');
      assertEquals(await answers(client, `PATH=$PATH:${bin}`, 'passing'), true);
    });
  } finally {
    eve.close();
    client.close();
    await testCtx.teardown();
  }
});
