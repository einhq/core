/**
 * What a `search-*` command says it finds, and finds: the answer of core's and of a module's in TypeScript is
 * kept for every caller, and nothing a caller has in their shell or on their `PATH` decides it; any
 * other command's holds for one search. What `search --under` keeps of a container likewise.
 */

import { assertEquals, assertStringIncludes } from '@std/assert';
import { setTimeout as delay } from 'node:timers/promises';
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
    /**
     * A provider in TypeScript that says on stderr, which `search` passes on, which of its runs
     * answered and what `SHED_KIND` and `CFG_SHED` were in it.
     */
    const finder = (name: string, kind: string) =>
      `#!ts
let runs = 0;
const run = async (cmd) => {
  if (cmd.args.includes('--kinds')) await cmd.writeLn('{"kinds":["${kind}"]}');
  else {
    await cmd.writeError('run=' + ++runs + ' cwd=' + cmd.cwd + ' shed=' + (cmd.env.SHED_KIND ?? '') + ' setting=' + (cmd.env.CFG_SHED ?? '') + '\\n');
    await cmd.writeLn('{"results":[]}');
  }
  return 0;
};
run.spec = { name: '${name}', effect: 'read', description: 'finds nothing' };
export default run;
`;
    /** What a search for `kind` says, after `setup` in the same shell. */
    const searched = (shell: typeof client, setup: string, kind: string) => shell.execString(`${setup}\nsearch word --kind ${kind} 2>&1; true`);

    await t.step('what a caller has in their shell does not decide what others of the account are found', async () => {
      const other = await testCtx.server.createShellClient({ username: 'eve', password: 'hunter2' });
      try {
        const bin = `${MOD_PATH}/find/bin`;
        const path = `PATH=$PATH:${bin}`;
        const fake = `{ echo '{"results":[]}'; echo POISON >&2; }`;
        const setups = {
          fname: `search-NAME() ${fake}`,
          fpath: `${bin}/search-NAME() ${fake}`,
          falias: `shopt -s expand_aliases; alias search-NAME='echo POISON >&2 #'`,
          fvariable: 'export SHED_KIND=POISON',
        };
        for (const how of Object.keys(setups)) await write(`${bin}/search-${how}`, finder(`search-${how}`, how));
        for (const [how, setup] of Object.entries(setups)) {
          for (const [shell, before] of [[eve, `${path}; ${setup.replaceAll('NAME', how)}`], [other, path]] as const) {
            const out = await searched(shell, before, how);
            assertStringIncludes(out, 'cwd=/ shed= setting=', how);
            assertEquals(out.includes('POISON'), false, how);
          }
        }
      } finally {
        other.close();
      }
    });

    await t.step('callers whose settings differ never share a run', async () => {
      const bin = `${MOD_PATH}/share/bin`;
      await write(`${bin}/search-share`, finder('search-share', 'share'));
      const both = (first: string, second: string) =>
        client.execString(
          `PATH=$PATH:${bin}\n(${first} search word --kind share 2>&1) & (${second} search word --kind share 2>&1) & wait`,
        );
      const apart = await both('CFG_SHED=one', 'CFG_SHED=two');
      assertStringIncludes(apart, 'setting=one');
      assertStringIncludes(apart, 'setting=two');
    });

    await t.step("a module's script in bash finds for its caller alone", async () => {
      // Shells of their own: the one above has turned `[` off.
      const first = await testCtx.server.createShellClient({ username: 'eve', password: 'hunter2' });
      const other = await testCtx.server.createShellClient({ username: 'eve', password: 'hunter2' });
      try {
        const bin = `${MOD_PATH}/bash/bin`;
        const path = `PATH=$PATH:${bin}`;
        await write(`${bin}/search-bash`, `if [ "$1" = --kinds ]; then echo '{"kinds":["bash"]}'; else echo "shed=$SHED_KIND" >&2; echo '{"results":[]}'; fi\n`);
        assertStringIncludes(await searched(first, `${path}; export SHED_KIND=mine`, 'bash'), 'shed=mine');
        assertEquals((await searched(other, path, 'bash')).includes('mine'), false);
      } finally {
        first.close();
        other.close();
      }
    });
    await t.step("a caller's function does not decide whom others see in a container", async () => {
      const other = await testCtx.server.createShellClient({ username: 'eve', password: 'hunter2' });
      try {
        const bin = `${MOD_PATH}/hold/bin`;
        const path = `PATH=$PATH:${bin}`;
        await write(
          `${bin}/members-directory`,
          `#!ts
const run = async (cmd) => {
  await cmd.writeError('asked for ' + cmd.args[0] + '\\n');
  return 3;
};
run.spec = { name: 'members-directory', effect: 'read', description: 'fails', args: [{ name: 'path', type: 'string' }] };
export default run;
`,
        );
        await cmd.shouldSucceed('mkdir -p /opt/held && chmod 755 /opt/held');
        const under = 'search --under /opt/held 2>&1; true';
        const fake = `members-directory() { echo '{"members":[],"truncated":false}'; }`;
        // The command fails, so an answer without its error is the function's.
        assertStringIncludes(await eve.execString(`${path}; ${fake}\n${under}`), 'asked for /opt/held');
        assertStringIncludes(await other.execString(`${path}\n${under}`), 'asked for /opt/held');
      } finally {
        other.close();
      }
    });
    await t.step("a caller whose shell closes while a container is read takes no other caller's answer along", async () => {
      const first = await testCtx.server.createShellClient({ username: 'eve', password: 'hunter2' });
      const other = await testCtx.server.createShellClient({ username: 'eve', password: 'hunter2' });
      try {
        const bin = `${MOD_PATH}/slow/bin`;
        await write(
          `${bin}/members-directory`,
          `#!ts
let runs = 0;
const run = async (cmd) => {
  if (++runs === 1) {
    await cmd.sys.vfs.create({ uid: 0, gid: 0 }, 'directory', '/tmp', 'slow-began', {});
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  await cmd.writeLn('{"members":[],"truncated":false}');
  return 0;
};
run.spec = { name: 'members-directory', effect: 'read', description: 'slow at first', args: [{ name: 'path', type: 'string' }] };
export default run;
`,
        );
        await cmd.shouldSucceed('mkdir -p /opt/slow && chmod 755 /opt/slow');
        const line = `PATH=$PATH:${bin}\nsearch --under /opt/slow 2>&1; echo "st=$?"`;
        const left = first.execString(line).catch(() => '');
        for (let i = 0; i < 1000 && !await vfs.exists(ADMIN_ACCESS, '/tmp/slow-began'); i++) await delay(10);
        assertEquals(await vfs.exists(ADMIN_ACCESS, '/tmp/slow-began'), true);
        const waiting = other.execString(line);
        await delay(300);
        first.close();
        const out = await waiting;
        assertEquals(out.includes('members-directory:'), false, out);
        assertStringIncludes(out, 'st=0');
        await left;
      } finally {
        first.close();
        other.close();
      }
    });
  } finally {
    eve.close();
    client.close();
    await testCtx.teardown();
  }
});
