/**
 * `repairs`: what core and the modules declare is run once each, in the order of the modules'
 * dependencies and of what each goes after; one that waits, fails or asks is come back to when its
 * time is up, one stopped half-way at the next run, and a module's that is new at the next run too.
 */

import { assertEquals, assertMatch } from '@std/assert';
import type { RepairEntry } from '../../../../../lib/api/system.ts';
import { ADMIN_ACCESS } from '../../../../../lib/access/mod.ts';
import { MOD_PATH, REPAIRS_PATH } from '../../../../../lib/paths.ts';
import { CORE_REPAIRS, readRepairRecords, type RepairDecl, validateRepairs, writeRepairRecord } from '../../../../../lib/repairs/mod.ts';
import { waitFor } from '../../../../../registries/test/relay-wait.ts';
import { shq } from '../../../../../lib/shell-quote/mod.ts';
import { createTestContext, testCommands } from '../../../../../testing/mod.ts';

Deno.test('a repair that is not declared as it should be is told', () => {
  const good = { id: 'one', description: 'd', command: 'true' };
  assertEquals(validateRepairs(undefined), []);
  assertEquals(validateRepairs(CORE_REPAIRS), []);
  assertEquals(validateRepairs([good, { ...good, id: 'two', after: ['a/b'], asks: { command: 'c', count: 'n' } }]), []);
  for (const bad of [{}, [{}], [null], [good, good], [{ ...good, id: 'A b' }], [{ ...good, command: '' }], [{ ...good, after: 'x' }], [{ ...good, asks: { command: 'c' } }]]) {
    assertEquals(validateRepairs(bad).length, 1, JSON.stringify(bad));
  }
});

Deno.test({ name: 'repairs', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const testCtx = createTestContext({ boot: true });
  const { vfs } = await testCtx.setup();
  const client = await testCtx.server.createShellClient();
  const cmd = testCommands(client);
  await cmd.shouldSucceed('mkdir -p /tmp/said');

  /** A module of that name with these repairs. */
  const install = async (name: string, repairs: Partial<RepairDecl>[], dependencies: Record<string, string> = {}) => {
    const manifest = { name, version: '0.1.0', dependencies, repairs: repairs.map((repair) => ({ description: 'Mends', ...repair })) };
    await cmd.shouldSucceed(`mkdir -p ${MOD_PATH}/${name} && echo ${shq(JSON.stringify(manifest))} > ${MOD_PATH}/${name}/mod.json`);
  };
  /** A command that notes that it ran. */
  const noting = (word: string, then = 'true') => `echo ${word} >> /tmp/said/log; ${then}`;
  const ran = async () =>
    (await client.execString('JSON_OUTPUT=0; echo >> /tmp/said/log; cat /tmp/said/log; rm /tmp/said/log > /dev/null; echo .')).trim().split('\n').filter((line) =>
      line && line !== '.'
    );
  const run = (args = '') => client.exec(`JSON_OUTPUT=0 repairs run ${args}`);
  const states = async () => Object.fromEntries((await client.execJson<RepairEntry[]>('repairs list')).map(({ name, state }) => [name, state]));
  /** As if the time a repair waits for had come. */
  const come = async (name: string) => await writeRepairRecord(vfs, name, { ...(await readRepairRecords(vfs))[name], next: Date.now() - 1 });

  try {
    await t.step('each runs once, a module after those it depends on, and one after what it goes after', async () => {
      await install('alpha', [{ id: 'late', command: noting('late'), after: ['alpha/early', 'gone/one'] }, { id: 'early', command: noting('early') }], { zeta: '^0.1.0' });
      await install('zeta', [{ id: 'base', command: noting('base') }]);
      await run();
      assertEquals(await ran(), ['base', 'early']);
      await run();
      assertEquals(await ran(), ['late']);
      await run();
      assertEquals(await ran(), []);
      const all = await states();
      assertEquals(Object.keys(all), [...CORE_REPAIRS.map(({ id }) => `core/${id}`), 'zeta/base', 'alpha/late', 'alpha/early']);
      assertEquals(new Set(Object.values(all)), new Set(['done']));
    });

    await t.step("what is kept is the administrators' and goes with the database", async () => {
      const { props } = await vfs.get(ADMIN_ACCESS, REPAIRS_PATH);
      assertEquals([props.mode! & 0o777, props.tier], [0o600, 'db']);
    });

    await t.step('one that waits is tried again every time, however often, and what goes after it waits too', async () => {
      await install('beta', [{ id: 'away', command: noting('away', 'exit 75') }, { id: 'next', command: noting('next'), after: ['beta/away'] }, {
        id: 'missing',
        command: 'no-such-command',
      }]);
      await run();
      assertEquals(await ran(), ['away']);
      for (let i = 0; i < 5; i++) {
        await run();
        assertEquals(await ran(), ['away']);
      }
      assertEquals((await states())['beta/missing'], 'waiting');
      await install('beta', [{ id: 'away', command: noting('here') }, { id: 'next', command: noting('next'), after: ['beta/away'] }]);
      await run();
      assertEquals(await ran(), ['here', 'next']);
    });

    await t.step('one that fails is tried again later each time, and is then told of in health', async () => {
      await install('gamma', [{ id: 'bad', command: noting('bad', 'echo no luck >&2; exit 3') }]);
      for (let i = 0; i < 4; i++) {
        await run();
        assertEquals(await ran(), ['bad']);
        await run();
        assertEquals(await ran(), []);
        if (i < 3) {
          assertEquals((await states())['gamma/bad'], 'waiting');
          await come('gamma/bad');
        }
      }
      assertEquals((await states())['gamma/bad'], 'failed');
      assertMatch(await client.execString('JSON_OUTPUT=0 health || true'), /repair gamma\/bad.*failed 4 times: no luck/);
      assertEquals((await run('gamma/bad')).success, false);
      assertEquals(await ran(), ['bad']);
      await cmd.shouldSucceed('repairs skip gamma/bad');
      await run();
      assertEquals(await ran(), []);
    });

    await t.step('one that asks only looks, and runs on a yes', async () => {
      const asks = (count: number): Partial<RepairDecl> => ({
        id: 'choose',
        command: noting('chosen'),
        asks: { command: `${noting('look')}; echo '{"left":${count}}'`, count: 'left' },
      });
      await install('delta', [asks(3)]);
      await run();
      assertEquals(await ran(), ['look']);
      assertEquals((await states())['delta/choose'], 'asks');
      assertMatch(await client.execString('JSON_OUTPUT=0 health || true'), /repair delta\/choose.*3 to decide on/);
      await cmd.shouldSucceed('repairs run delta/choose');
      assertEquals(await ran(), ['chosen']);
      assertEquals((await states())['delta/choose'], 'done');
      await install('epsilon', [asks(0)]);
      await run();
      assertEquals(await ran(), ['look']);
      assertEquals((await states())['epsilon/choose'], 'done');
    });

    await t.step('one stopped half-way is kept nothing of, and no two run at once', async () => {
      await install('eta', [{ id: 'long', command: noting('long', 'sleep 30') }]);
      const hangUp = new AbortController();
      const shell = await testCtx.harness.openShell();
      const running = shell.runAndCapture('repairs run', undefined, { signal: hangUp.signal });
      await waitFor(async () => (await states())['eta/long'] === 'running', 5000);
      assertEquals((await run('zeta/base')).success, false);
      assertEquals((await run()).success, true);
      hangUp.abort();
      await running;
      await waitFor(async () => (await states())['eta/long'] !== 'running', 5000);
      assertEquals(await ran(), ['long']);
      assertEquals((await states())['eta/long'], 'waiting');
      assertEquals((await readRepairRecords(vfs))['eta/long'], undefined);
    });

    await t.step('one whose own command is stopped is not done, and two started together do not both run', async () => {
      await install('eta', [{ id: 'long', command: 'exit 130' }]);
      await run();
      assertEquals((await readRepairRecords(vfs))['eta/long'], undefined);
      await install('eta', [{ id: 'long', command: noting('long', 'sleep 1') }]);
      await Promise.all([run(), run(), run()]);
      assertEquals(await ran(), ['long']);
    });

    await t.step('one that failed is waited for until it is done', async () => {
      await install('kappa', [{ id: 'first', command: noting('first', 'exit 1') }, { id: 'second', command: noting('second'), after: ['kappa/first'] }]);
      await run();
      assertEquals(await ran(), ['first']);
      await install('kappa', [{ id: 'first', command: noting('first') }, { id: 'second', command: noting('second'), after: ['kappa/first'] }]);
      await come('kappa/first');
      await run();
      assertEquals(await ran(), ['first', 'second']);
    });

    await t.step('one that comes back does when its days are up', async () => {
      await install('theta', [{ id: 'weekly', command: noting('weekly'), everyDays: 7 }]);
      await run();
      await run();
      assertEquals(await ran(), ['weekly']);
      await come('theta/weekly');
      await run();
      assertEquals(await ran(), ['weekly']);
    });

    await t.step('the service finds the commands of a module installed after it started', async () => {
      const script = await Deno.readTextFile(new URL('../../../../../builtin/core/services/repairs/start.sh', import.meta.url));
      const hangUp = new AbortController();
      const shell = await testCtx.harness.openShell({ PATH: '/usr/bin' });
      const service = shell.runAndCapture(script.replace('sleep 300', 'sleep 0').replace('sleep 3600', 'sleep 0.2'), undefined, { signal: hangUp.signal });
      await install('iota', [{ id: 'own', command: 'iota-mend' }]);
      await waitFor(async () => (await readRepairRecords(vfs))['iota/own']?.state === 'waiting', 5000);
      await cmd.shouldSucceed(
        `mkdir -p ${MOD_PATH}/iota/bin && printf '#!/bin/bash\necho mended >> /tmp/said/log\n' > ${MOD_PATH}/iota/bin/iota-mend && chmod 755 ${MOD_PATH}/iota/bin/iota-mend && mkdir -p /etc/bashrc.d && echo 'export PATH="$PATH:${MOD_PATH}/iota/bin"' >> /etc/bashrc.d/admin`,
      );
      await waitFor(async () => (await readRepairRecords(vfs))['iota/own']?.state === 'done', 5000);
      hangUp.abort();
      await service;
      assertEquals(await ran(), ['mended']);
    });

    await t.step('it is for administrators', async () => {
      await cmd.shouldSucceed('user-create anna && user-passwd anna --new-password hunter2');
      const anna = await testCtx.server.createShellClient({ username: 'anna', password: 'hunter2' });
      for (const args of ['list', 'run', 'skip core/hidden']) assertEquals((await anna.exec(`repairs ${args}`)).success, false);
    });
  } finally {
    await testCtx.teardown();
  }
});
