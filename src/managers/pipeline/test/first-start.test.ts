/**
 * The engine's first start, when its trigger queue is not there yet: a fact announced while it reads
 * the definitions is kept, and runs the pipeline it is for.
 */

import { assertEquals } from '@std/assert';
import { ADMIN_ACCESS } from '../../../lib/access/mod.ts';
import { EVENTS_NODE_PATH, PIPELINE_INSTANCES_PATH, PIPELINE_QUEUE_PATH } from '../../../lib/paths.ts';
import { SystemTestHarness } from '../../../testing/mod.ts';
import { PATIENCE_MS } from '../../../testing/patience.ts';
import { PipelineEngine } from '../engine.ts';
import type { PipelineInstanceAttrs } from '../types.ts';

const harness = new SystemTestHarness({ ssh: false, boot: true });

Deno.test({ name: 'a fact announced while the engine reads its definitions for the first time', sanitizeResources: false, sanitizeOps: false }, async () => {
  const { loadDefinitions } = PipelineEngine.prototype;
  const { vfs } = await harness.start();
  const client = await harness.createShellClient();
  const run = async (command: string): Promise<void> => {
    const res = await client.exec(command);
    assertEquals(res.success, true, `${command}: ${res.error}`);
  };

  try {
    await run('mkdir -p /work/subject');
    await run(`printf 'name: early\\ntrigger:\\n  on: test.early\\nsteps:\\n  only:\\n    command: "true"\\n' > /work/early.yaml`);
    await run('pipeline define /work/early.yaml');
    await run('service stop pipeline-engine');
    await run(`rm ${PIPELINE_QUEUE_PATH}`);

    let announced = false;
    PipelineEngine.prototype.loadDefinitions = async function () {
      if (!announced) {
        announced = true;
        const event = { id: 'early-1', type: 'test.early', subject: '/work/subject', time: Date.now(), source: 'test' };
        const events = await vfs.open(ADMIN_ACCESS, EVENTS_NODE_PATH, { mode: 'a' });
        try {
          await events.write(new TextEncoder().encode(JSON.stringify(event) + '\n'));
        } finally {
          await events.close();
        }
        // A fact is delivered after it is written: reading many definitions takes longer than that.
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      await loadDefinitions.call(this);
    };
    await run('service start pipeline-engine');

    const instance = `${PIPELINE_INSTANCES_PATH}/early/${(await vfs.get(ADMIN_ACCESS, '/work/subject')).id}`;
    const status = () => vfs.get<PipelineInstanceAttrs>(ADMIN_ACCESS, instance).then((node) => node.attrs.status, () => undefined);
    const deadline = Date.now() + PATIENCE_MS;
    while (await status() !== 'completed' && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    assertEquals([announced, await status()], [true, 'completed']);
  } finally {
    PipelineEngine.prototype.loadDefinitions = loadDefinitions;
    client.close();
    await harness.stop();
  }
});
