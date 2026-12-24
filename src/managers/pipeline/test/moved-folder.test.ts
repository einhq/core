/**
 * Renaming a folder keeps the work waiting for what is in it.
 *
 * The rename is an event of the folder alone, so nothing announces the files under it at their new
 * paths, while their runs hold the old ones. A run that finds its node at another path is
 * cancelled and starts over there, unless the pipeline does not take what lies at the new place.
 */

import { PIPELINE_INSTANCES_PATH, POOLS_PATH } from '../../../lib/paths.ts';
import { assertEquals } from '@std/assert';
import { ADMIN_ACCESS } from '../../../lib/access/mod.ts';
import { SystemTestHarness } from '../../../testing/mod.ts';
import type { PipelineInstanceAttrs, PipelineStepAttrs } from '../types.ts';
import { PATIENCE_MS } from '../../../testing/patience.ts';

const harness = new SystemTestHarness({ ssh: false, boot: true });

async function waitFor(predicate: () => Promise<boolean>, what: string, timeoutMs = PATIENCE_MS): Promise<void> {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

Deno.test({
  name: 'pipeline subject whose folder is renamed before its run is done',
  sanitizeResources: false,
  sanitizeOps: false,
}, async (t) => {
  const { vfs } = await harness.start();
  const client = await harness.createShellClient();

  const script = async (path: string, body: string): Promise<void> => {
    await client.exec(`mkfile ${path} && chmod 755 ${path}`);
    const handle = await vfs.open(ADMIN_ACCESS, path, { mode: 'w' });
    try {
      await handle.write(new TextEncoder().encode(body + '\n'));
    } finally {
      await handle.close();
    }
  };

  const define = async (name: string, lines: string[]): Promise<void> => {
    await script(`/opt/${name}.yaml`, [`name: ${name}`, ...lines].join('\n'));
    assertEquals((await client.exec(`pipeline define /opt/${name}.yaml`)).success, true);
  };

  let eventSeq = 0;
  const announce = async (type: string, subject: string, data: Record<string, string> = {}): Promise<void> => {
    const id = `01JTESTMOVEDFOLDERS${String(eventSeq++).padStart(7, '0')}`;
    await client.exec(`echo ${JSON.stringify(JSON.stringify({ id, type, subject, time: Date.now(), source: 'test', data }))} > /dev/events`);
  };

  /** A file in a folder of its own; returns its node's id. */
  const fileIn = async (dir: string): Promise<string> => {
    await client.exec(`mkdir -p ${dir} && mknode -t file --as "name=a.bin" ${dir}/a.bin`);
    return (await vfs.get(ADMIN_ACCESS, `${dir}/a.bin`)).id;
  };

  const instanceOf = async (pipeline: string, id: string): Promise<PipelineInstanceAttrs | undefined> => {
    try {
      return (await vfs.get<PipelineInstanceAttrs>(ADMIN_ACCESS, `${PIPELINE_INSTANCES_PATH}/${pipeline}/${id}`)).attrs;
    } catch {
      return undefined;
    }
  };
  const stepOf = async (pipeline: string, id: string, step: string): Promise<PipelineStepAttrs> =>
    (await vfs.get<PipelineStepAttrs>(ADMIN_ACCESS, `${PIPELINE_INSTANCES_PATH}/${pipeline}/${id}/steps/${step}`)).attrs;
  const marks = async (name: string): Promise<string> => (await client.execString(`cat /tmp/marks-${name}`)).trim();

  try {
    await client.exec('mkdir -p /opt/steps && mkdir -p /work');
    await script('/opt/steps/folder-mark', 'echo "$2 $3" >> "/tmp/marks-$1"');
    await script('/opt/steps/folder-hold', 'echo "$1" >> /tmp/held\nsleep 2');
    await client.exec(`echo 'export PATH="$PATH:/opt/steps"' >> /etc/bashrc`);

    await t.step('a run under way starts over at the new path, its event along', async () => {
      await define('test-folder-inline', [
        'trigger:',
        '  on: test.folder.inline',
        'steps:',
        '  hold:',
        '    command: folder-hold $NODE_PATH',
        '  mark:',
        '    command: folder-mark inline $NODE_PATH $EVENT_BESIDE',
        '    dependsOn: [hold]',
      ]);
      const id = await fileIn('/work/old');
      await announce('test.folder.inline', '/work/old/a.bin', { beside: '/work/old/b.bin' });
      await waitFor(async () => (await client.exec('cat /tmp/held')).success, 'the first step to start');
      await client.exec('mv /work/old /work/new');

      await waitFor(async () => {
        const attrs = await instanceOf('test-folder-inline', id);
        return attrs?.triggerPath === '/work/new/a.bin' && attrs.status === 'completed';
      }, 'the run at the new path to complete');
      assertEquals(await marks('inline'), '/work/new/a.bin /work/new/b.bin');
    });

    await t.step('a job waiting in a pool is done at the new path, one started by hand too', async () => {
      await define('test-folder-pooled', [
        'trigger:',
        '  on: test.folder.pooled',
        'steps:',
        '  mark:',
        '    command: folder-mark pooled $NODE_PATH',
        '    pool: folderpool',
        '    kind: folder',
      ]);
      const announced = await fileIn('/work/first');
      const byHand = await fileIn('/work/second');
      await announce('test.folder.pooled', '/work/first/a.bin');
      assertEquals((await client.exec('pipeline start test-folder-pooled /work/second/a.bin')).success, true);
      for (const id of [announced, byHand]) {
        await waitFor(
          async () => await instanceOf('test-folder-pooled', id) !== undefined && (await stepOf('test-folder-pooled', id, 'mark')).status === 'waiting',
          'the job to wait',
        );
      }
      await client.exec('mv /work/first /work/third && mv /work/second /work/fourth');

      // Only now is there a worker to claim them.
      await client.exec('mkdir -p /opt/folderpool-worker');
      await script('/opt/folderpool-worker/start.sh', `pipeline-worker --pool ${POOLS_PATH}/folderpool --concurrency 1`);
      assertEquals(
        (await client.exec('service add folderpool-worker /opt/folderpool-worker && service enable folderpool-worker && service start folderpool-worker')).success,
        true,
      );

      for (const [id, path] of [[announced, '/work/third/a.bin'], [byHand, '/work/fourth/a.bin']]) {
        await waitFor(async () => {
          const attrs = await instanceOf('test-folder-pooled', id);
          return attrs?.triggerPath === path && attrs.status === 'completed';
        }, `the run at ${path} to complete`);
      }
      assertEquals((await marks('pooled')).split('\n').map((line) => line.trim()).sort(), ['/work/fourth/a.bin', '/work/third/a.bin']);
    });

    await t.step('a run is not taken along to a place its pipeline does not take', async () => {
      await define('test-folder-inbox', [
        'trigger:',
        '  on: test.folder.inbox',
        '  match:',
        "    nodePath: '/work/inbox/**'",
        'steps:',
        '  hold:',
        '    command: folder-hold $NODE_PATH',
        '  mark:',
        '    command: folder-mark inbox $NODE_PATH',
        '    dependsOn: [hold]',
      ]);
      const id = await fileIn('/work/inbox/letters');
      await announce('test.folder.inbox', '/work/inbox/letters/a.bin');
      await waitFor(async () => (await client.execString('cat /tmp/held')).includes('/work/inbox/letters/a.bin'), 'the first step to start');
      await client.exec('mv /work/inbox/letters /work/letters');

      await waitFor(async () => (await instanceOf('test-folder-inbox', id))?.status === 'cancelled', 'the run to be cancelled');
      assertEquals(
        await vfs.poolJobs(ADMIN_ACCESS, `${POOLS_PATH}/triggers`, { dedupKey: `test-folder-inbox/${id}` }).then((jobs) => jobs.filter((job) => job.state !== 'done')),
        [],
      );
      assertEquals((await instanceOf('test-folder-inbox', id))?.triggerPath, '/work/inbox/letters/a.bin');
    });
  } finally {
    client.close();
    await harness.stop();
  }
});
