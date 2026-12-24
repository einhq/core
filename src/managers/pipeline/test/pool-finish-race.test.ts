/**
 * A pooled step whose run ends while an advance looks at it keeps what its worker wrote
 * (EIN-2283).
 *
 * An advance reads the steps and then looks up the job of each one that is `running`. The worker
 * takes no lock of the engine's: it can settle the step and its job in between, and the next one
 * can claim a requeued job right after the lookup. Read together, the old step and the new job
 * look like a run whose worker died, and a repair written over the step would run the work again.
 *
 * The lookup itself is where the worker's writes are made here, which is exactly the losing
 * interleaving, every time.
 */

import { PIPELINE_INSTANCES_PATH, POOLS_PATH } from '../../../lib/paths.ts';
import { assertEquals, assertExists } from '@std/assert';
import { join } from '@std/path';
import { ADMIN_ACCESS } from '../../../lib/access/mod.ts';
import { SystemTestHarness } from '../../../testing/mod.ts';
import type { PipelineInstanceAttrs, PipelineStepAttrs } from '../types.ts';
import { PATIENCE_MS } from '../../../testing/patience.ts';

const POOL = `${POOLS_PATH}/finishpool`;
const NAME = 'finish-race';
const MIME = `application/x-${NAME}`;
const LEASE_MS = 10 * 60_000;

const harness = new SystemTestHarness({ ssh: false, boot: true });

async function waitFor(predicate: () => Promise<boolean>, what: string, timeoutMs = PATIENCE_MS): Promise<void> {
  const start = Date.now();
  for (;;) {
    try {
      if (await predicate()) return;
    } catch { /* not there yet */ }
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

Deno.test({
  name: 'a pooled step that ends during an advance is not run again',
  sanitizeResources: false,
  sanitizeOps: false,
}, async (t) => {
  const { vfs } = await harness.start();
  const client = await harness.createShellClient();

  const stepAttrs = async (path: string) => (await vfs.get<PipelineStepAttrs>(ADMIN_ACCESS, path)).attrs;
  const liveJobs = async (stepPath: string) => await vfs.poolJobs(ADMIN_ACCESS, POOL, { state: ['ready', 'claimed'], dedupKey: stepPath });

  /** Start an instance and claim its step as the worker `owner` would, up to the step's `running`. */
  const startAndClaim = async (file: string, owner: string) => {
    await client.exec(`mknode -t file --as "name=${file}" --as "mimetype=${MIME}" /work/${file}`);
    const id = (await vfs.get(ADMIN_ACCESS, `/work/${file}`)).id;
    await client.exec(`chmod 644 /work/${file}`);

    const instancePath = join(PIPELINE_INSTANCES_PATH, NAME, id);
    const stepPath = join(instancePath, 'steps', 'work');
    await waitFor(async () => (await liveJobs(stepPath)).length === 1, 'the step to be pooled');

    const job = await vfs.poolClaim(ADMIN_ACCESS, POOL, { owner, leaseMs: LEASE_MS });
    assertExists(job);
    assertEquals(job.dedupKey, stepPath);
    await vfs.update<PipelineStepAttrs>(ADMIN_ACCESS, stepPath, { attrs: { status: 'running', startedAt: Date.now(), attempts: job.attempts } });
    // Its own advance has then read the step `running` and its job claimed.
    await waitFor(async () => (await vfs.get<PipelineInstanceAttrs>(ADMIN_ACCESS, instancePath)).attrs.status === 'running', 'the instance to run');
    return { instancePath, stepPath, job };
  };

  /** Make `before` and `after` happen around the engine's next lookup of the job of `stepPath`. */
  const aroundNextLookup = async (stepPath: string, around: { before?: () => Promise<void>; after?: () => Promise<void> }): Promise<void> => {
    const lookup = vfs.poolJobs;
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    let settled = false;
    promise.catch(() => {}).finally(() => settled = true);
    vfs.poolJobs = async (access, path, query) => {
      if (query?.dedupKey !== stepPath) return await lookup.call(vfs, access, path, query);
      vfs.poolJobs = lookup;
      try {
        await around.before?.();
        const found = await lookup.call(vfs, access, path, query);
        await around.after?.();
        resolve();
        return found;
      } catch (err) {
        reject(err);
        throw err;
      }
    };
    try {
      // An advance that changes nothing about the run.
      await vfs.update<PipelineStepAttrs>(ADMIN_ACCESS, stepPath, { attrs: { outputAt: Date.now() } });
      await waitFor(() => Promise.resolve(settled), 'the engine to look up the job');
      await promise;
    } finally {
      vfs.poolJobs = lookup;
    }
  };

  try {
    await client.exec('mkdir -p /work');
    await client.exec(`mkfile /work/${NAME}.yaml`);
    const handle = await vfs.open(ADMIN_ACCESS, `/work/${NAME}.yaml`, { mode: 'w' });
    try {
      await handle.write(new TextEncoder().encode(
        [
          `name: ${NAME}`,
          'trigger:',
          '  event: updated',
          '  nodeType: file',
          '  match:',
          `    mimetype: ${MIME}`,
          'steps:',
          '  work:',
          // Never runs: the test is the pool's only worker.
          '    command: finish-never $NODE_PATH',
          '    pool: finishpool',
          '',
        ].join('\n'),
      ));
    } finally {
      await handle.close();
    }
    assertEquals((await client.exec(`pipeline define /work/${NAME}.yaml`)).success, true);

    await t.step('a step completed before its job is looked up stays completed', async () => {
      const { instancePath, stepPath, job } = await startAndClaim('done.bin', 'worker-1');

      await aroundNextLookup(stepPath, {
        // As a worker settles a run: the step first, then the job.
        before: async () => {
          await vfs.update<PipelineStepAttrs>(ADMIN_ACCESS, stepPath, { attrs: { status: 'completed', completedAt: Date.now(), exitCode: 0 } });
          await vfs.poolComplete(ADMIN_ACCESS, POOL, job.id, 'worker-1', { exitCode: 0 });
        },
      });

      await waitFor(
        async () => (await vfs.get<PipelineInstanceAttrs>(ADMIN_ACCESS, instancePath)).attrs.status === 'completed',
        'the instance to complete without another run',
      );
      assertEquals((await stepAttrs(stepPath)).status, 'completed');
      assertEquals((await liveJobs(stepPath)).length, 0);
    });

    await t.step('a requeued job claimed after it was looked up keeps its step running', async () => {
      const { stepPath, job } = await startAndClaim('again.bin', 'worker-1');
      const secondStart = Date.now() + 1000;

      await aroundNextLookup(stepPath, {
        before: async () => {
          await vfs.poolRelease(ADMIN_ACCESS, POOL, job.id, 'worker-1');
        },
        after: async () => {
          const next = await vfs.poolClaim(ADMIN_ACCESS, POOL, { owner: 'worker-2', leaseMs: LEASE_MS });
          assertEquals(next?.id, job.id);
          // The release gave the attempt back, so only the start tells the two runs apart.
          assertEquals(next?.attempts, job.attempts);
          await vfs.update<PipelineStepAttrs>(ADMIN_ACCESS, stepPath, { attrs: { status: 'running', startedAt: secondStart, attempts: next?.attempts } });
        },
      });

      // Let the advance that lost the race finish its writes.
      await new Promise((r) => setTimeout(r, 500));
      const after = await stepAttrs(stepPath);
      assertEquals([after.status, after.startedAt], ['running', secondStart]);
    });
  } finally {
    client.close();
    await harness.stop();
  }
});
