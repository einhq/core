/**
 * A trigger's `under` takes a subject in that folder, the folder itself included, in both trigger
 * forms. A probe pipeline without it watches the same nodes, so the guarded pipeline's silence is a
 * verdict, not a delay.
 */

import { assertEquals } from '@std/assert';
import { ADMIN_ACCESS } from '../../../lib/access/mod.ts';
import { PIPELINE_INSTANCES_PATH } from '../../../lib/paths.ts';
import { SystemTestHarness } from '../../../testing/mod.ts';
import { PATIENCE_MS } from '../../../testing/patience.ts';

const harness = new SystemTestHarness({ ssh: false, boot: true });
const FACT = 'test.under.happened';

Deno.test({ name: 'trigger under takes a folder and what lies in it', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const { vfs } = await harness.start();
  const client = await harness.createShellClient();

  const define = async (name: string, trigger: string[]) => {
    const yaml = [`name: ${name}`, 'trigger:', ...trigger, 'steps:', '  noop:', '    command: echo ran', ''].join('\n');
    await client.exec(`mkfile /work/${name}.yaml`);
    const handle = await vfs.open(ADMIN_ACCESS, `/work/${name}.yaml`, { mode: 'w' });
    try {
      await handle.write(new TextEncoder().encode(yaml));
    } finally {
      await handle.close();
    }
    assertEquals((await client.exec(`pipeline define /work/${name}.yaml`)).success, true, `define ${name}`);
  };
  const started = async (pipeline: string, path: string) => await vfs.exists(ADMIN_ACCESS, `${PIPELINE_INSTANCES_PATH}/${pipeline}/${(await vfs.get(ADMIN_ACCESS, path)).id}`);
  const until = async (pipeline: string, path: string) => {
    for (const end = Date.now() + PATIENCE_MS; !await started(pipeline, path);) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${pipeline} on ${path}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  try {
    await client.exec('mkdir -p /work/in && mkdir -p /work/inside');
    await define('under-fact', [`  on: ${FACT}`, '  under: /work/in']);
    await define('under-vfs', ['  event: updated', '  nodeType: file', '  under: /work/in/']);
    await define('under-probe', ['  event: updated', '  nodeType: file']);
    await define('under-fact-probe', [`  on: ${FACT}`]);

    await t.step('a raw event', async () => {
      // The one outside first, so that the one inside being started says the other was turned away.
      for (const path of ['/work/inside/a.bin', '/work/in/b.bin']) await client.exec(`mknode -t file ${path} && chmod 600 ${path}`);
      await until('under-vfs', '/work/in/b.bin');
      await until('under-probe', '/work/inside/a.bin');
      assertEquals(await started('under-vfs', '/work/inside/a.bin'), false);
    });

    await t.step('a fact', async () => {
      for (const subject of ['/work/inside/a.bin', '/work/in/b.bin', '/work/in']) {
        const event = { id: `under-${subject}`, type: FACT, subject, time: Date.now() };
        await client.exec(`echo ${JSON.stringify(JSON.stringify(event))} > /dev/events`);
      }
      await until('under-fact', '/work/in/b.bin');
      await until('under-fact', '/work/in');
      await until('under-fact-probe', '/work/inside/a.bin');
      assertEquals(await started('under-fact', '/work/inside/a.bin'), false);
    });
  } finally {
    await harness.stop();
  }
});
