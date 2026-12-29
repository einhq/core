/**
 * What a command does for a decision (`Command.forDecision`) is recorded as that decision's: its own
 * writes, and those of every script and command it runs, however deep, over a run's own
 * attribution, which stays. What it does as itself is not, and neither is what anyone types.
 */

import { assertEquals, assertStringIncludes } from '@std/assert';
import { ulid } from '@std/ulid';
import { ADMIN_ACCESS } from '../../../lib/access/mod.ts';
import { SystemTestHarness } from '../../../testing/mod.ts';
import type { Command } from '../command.ts';
import type { CmdFunction, CmdReturn } from '../types.ts';

const harness = new SystemTestHarness({ ssh: false });

Deno.test({ name: 'a command acts for a decision', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const { vfs, cem } = await harness.start();
  const client = await harness.createShellClient();
  const decision = ulid();
  const cause = ulid();

  const decide = async (cmd: Command): CmdReturn => {
    const deciding = cmd.forDecision(decision);
    await deciding.sys.vfs.create(deciding.access, 'directory', '/decided', 'own');
    await deciding.execute('mkdir /decided/run && (cd /decided && bash -c "mkdir deeper") && echo x > /decided/redirected');
    await deciding.executeInline('mkdir /decided/inline');
    await deciding.forDecision(decision, cause).execute('mkdir /decided/because');
    await cmd.execute('mkdir /decided/beside');
    await deciding.write(`${deciding.args.length} ${deciding.interrupted}`);
    return 0;
  };
  decide.spec = { name: 'test-decide', effect: 'write' as const, description: 'makes directories for a decision' };
  (cem as unknown as { commands: CmdFunction[] }).commands.push(decide as CmdFunction);

  const made = async (name: string) => {
    const [record] = await vfs.audit(ADMIN_ACCESS, { pathPrefix: `/decided/${name}`, op: 'create' });
    return [record?.decision, record?.cause];
  };

  try {
    await client.exec('mkdir /decided');

    await t.step('its writes and those of what it runs have the id', async () => {
      assertStringIncludes(await client.execString('JSON_OUTPUT=0 test-decide a b'), '2 false');
      for (const name of ['own', 'run', 'deeper', 'redirected', 'inline']) assertEquals([name, ...await made(name)], [name, decision, undefined]);
      assertEquals(await made('because'), [decision, cause]);
      assertEquals(await made('beside'), [undefined, undefined]);
    });

    await t.step("a run's own attribution stays beside it", async () => {
      await client.exec('rm -r /decided/*');
      const shell = await harness.openShell({ PATH: (await client.execString('JSON_OUTPUT=0 echo "$PATH"')).trim() });
      try {
        await shell.runAndCapture('test-decide', undefined, { attribution: { sid: 'pipeline:made-up/1' } });
      } finally {
        await shell.close();
      }
      const records = await vfs.audit(ADMIN_ACCESS, { sid: 'pipeline:made-up/1', op: 'create' });
      assertEquals(records.filter((record) => record.decision === decision).length, 6);
      assertEquals(records.filter((record) => record.decision === undefined).map((record) => record.path), ['/decided/beside']);
    });

    await t.step('no variable gives a command one', async () => {
      await client.exec(`DECISION=${decision} decision=${decision} mkdir /decided/typed`);
      assertEquals(await made('typed'), [undefined, undefined]);
    });

    await t.step('audit finds what a decision changed', async () => {
      const found = await client.execJson<{ path: string }[]>(`audit --decision ${decision} --op create -n 3`);
      assertEquals(found.length, 3);
    });
  } finally {
    client.close();
    await harness.stop();
  }
});
