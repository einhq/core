/**
 * A module's folder that goes missing while the engine runs, before the sweep has looked: a trigger's
 * `filter` or a step's `condition` whose command is gone with it decides nothing, and the work waits.
 */

import { assertEquals } from '@std/assert';
import { ADMIN_ACCESS } from '../../../lib/access/mod.ts';
import { PIPELINE_INSTANCES_PATH, POOLS_PATH } from '../../../lib/paths.ts';
import { SystemTestHarness } from '../../../testing/mod.ts';
import { PATIENCE_MS } from '../../../testing/patience.ts';
import { PipelineEngine } from '../engine.ts';
import type { PipelineInstanceAttrs, PipelineStepAttrs } from '../types.ts';

// No sweep comes during the test.
const harness = new SystemTestHarness({ ssh: false, boot: true, env: { CFG_PIPELINE_STUCK_SWEEP_MS: '3600000' } });

async function waitFor(predicate: () => Promise<boolean>, what: string): Promise<void> {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > PATIENCE_MS) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

Deno.test({ name: 'a pipeline that goes away between two sweeps', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  // The system's own engine, to see when it holds a pipeline.
  let engine: { away: Set<string> } | undefined;
  const { loadDefinitions } = PipelineEngine.prototype;
  PipelineEngine.prototype.loadDefinitions = function () {
    engine = this as unknown as { away: Set<string> };
    return loadDefinitions.call(this);
  };
  const { vfs } = await harness.start();
  const client = await harness.createShellClient();
  const run = async (command: string): Promise<void> => {
    const res = await client.exec(command);
    assertEquals(res.success, true, `${command}: ${res.error}`);
  };
  const write = async (path: string, body: string): Promise<void> => {
    await run(`mkfile ${path}`);
    const handle = await vfs.open(ADMIN_ACCESS, path, { mode: 'w' });
    try {
      await handle.write(new TextEncoder().encode(body + '\n'));
    } finally {
      await handle.close();
    }
  };
  const ship = async (name: string, rest: string): Promise<void> => {
    const trigger = `name: ${name}\ntrigger:\n  event: updated\n  nodeType: file\n  match:\n    mimetype: x/${name}\n`;
    await write(`/mods/thing/pipelines/${name}.yaml`, trigger + rest);
    await run(`pipeline define /mods/thing/pipelines/${name}.yaml`);
  };
  const file = async (name: string): Promise<string> => {
    await run(`mknode -t file --as "name=${name}" --as "mimetype=x/${name}" /work/${name}`);
    await run(`chmod 644 /work/${name}`);
    return (await vfs.get(ADMIN_ACCESS, `/work/${name}`)).id;
  };
  const status = async (path: string): Promise<string | undefined> => {
    try {
      return (await vfs.get<PipelineInstanceAttrs | PipelineStepAttrs>(ADMIN_ACCESS, `${PIPELINE_INSTANCES_PATH}/${path}`)).attrs.status;
    } catch {
      return undefined;
    }
  };
  const leave = () => run('mv --no-relink /mods/thing /mods/gone');
  /** The folder is back, and defining a pipeline again has the engine read the definitions. */
  const comeBack = async (name: string): Promise<void> => {
    await run('mv --no-relink /mods/gone /mods/thing');
    await run(`pipeline define /mods/thing/pipelines/${name}.yaml`);
  };

  try {
    await run('mkdir -p /mods/thing/pipelines /mods/thing/bin /work');
    await write('/mods/thing/bin/thing-wants', 'exit 0');
    await run('chmod 755 /mods/thing/bin/thing-wants');
    await run(`echo 'export PATH="$PATH:/mods/thing/bin"' >> /etc/bashrc`);
    await ship('filtered', '  filter: thing-wants\nsteps:\n  only:\n    command: "true"');
    await ship(
      'conditional',
      'steps:\n  first:\n    command: "while ! test -e /tmp/went-away-go; do sleep 0.1; done"\n  second:\n    command: "true"\n    condition: thing-wants\n    dependsOn: [first]',
    );
    await run('service stop pipeline-engine && service start pipeline-engine');

    await t.step('a trigger whose filter is gone waits in the pool', async () => {
      await leave();
      const id = await file('filtered');
      const jobs = async () => (await vfs.poolJobs(ADMIN_ACCESS, `${POOLS_PATH}/triggers`)).filter((job) => job.dedupKey === `filtered/${id}`);
      await waitFor(async () => (await jobs()).length > 0, 'the trigger is taken');
      assertEquals([(await jobs()).map((job) => job.state), await status(`filtered/${id}`)], [['ready'], undefined]);
      await comeBack('filtered');
      await waitFor(async () => await status(`filtered/${id}`) === 'completed', 'it runs');
    });

    await t.step('a step whose condition is gone is held, not skipped', async () => {
      const id = await file('conditional');
      const at = `conditional/${id}`;
      await waitFor(async () => await status(`${at}/steps/first`) === 'running', 'the first step runs');
      await leave();
      await run('mkfile /tmp/went-away-go');
      await waitFor(async () => await status(`${at}/steps/first`) === 'completed', 'the first step ends');
      await waitFor(() => Promise.resolve(engine!.away.has('conditional')), 'the engine holds the run');
      await comeBack('conditional');
      await waitFor(async () => await status(at) === 'completed', 'the run ends');
      assertEquals(await status(`${at}/steps/second`), 'completed');
    });
  } finally {
    PipelineEngine.prototype.loadDefinitions = loadDefinitions;
    client.close();
    await harness.stop();
  }
});
