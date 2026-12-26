/**
 * A pipeline whose definition's file is missing, as while its module's folder is on a disk that is
 * not mounted: its triggers wait, what comes meanwhile is matched by the YAML kept of it, its
 * runs stay where they are, and all of it goes on once the file is back. So does the work of one whose
 * module depends on a module that is away.
 */

import { assertEquals, assertRejects, assertStringIncludes } from '@std/assert';
import { ADMIN_ACCESS } from '../../../lib/access/mod.ts';
import type { HealReport } from '../../../lib/api/pipeline.ts';
import { MOD_INSTALL_PATH, MOD_PATH, PIPELINE_DEFINITIONS_PATH, PIPELINE_INSTANCES_PATH, POOLS_PATH } from '../../../lib/paths.ts';
import { SystemTestHarness } from '../../../testing/mod.ts';
import { PATIENCE_MS } from '../../../testing/patience.ts';
import { definitionAway } from '../away.ts';
import type { PipelineInstanceAttrs, PipelineStepAttrs } from '../types.ts';

const harness = new SystemTestHarness({ ssh: false, boot: true, env: { CFG_PIPELINE_STUCK_SWEEP_MS: '300' } });

const TRIGGERS = `${POOLS_PATH}/triggers`;

async function waitFor(predicate: () => Promise<boolean>, what: string): Promise<void> {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > PATIENCE_MS) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

Deno.test({ name: 'a pipeline whose definition is away', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const { vfs } = await harness.start();
  const client = await harness.createShellClient();
  const run = async (command: string): Promise<void> => {
    const res = await client.exec(command);
    assertEquals(res.success, true, `${command}: ${res.error}`);
  };

  const writeFile = async (path: string, body: string): Promise<void> => {
    await run(`mkfile ${path}`);
    const handle = await vfs.open(ADMIN_ACCESS, path, { mode: 'w' });
    try {
      await handle.write(new TextEncoder().encode(body + '\n'));
    } finally {
      await handle.close();
    }
  };
  /** A pipeline of the module, for files of the mimetype `x/<name>`. */
  const ship = async (name: string, step: string[], trigger: string[] = []): Promise<void> => {
    await writeFile(
      `/mods/thing/pipelines/${name}.yaml`,
      [`name: ${name}`, 'trigger:', '  event: updated', '  nodeType: file', '  match:', `    mimetype: x/${name}`, ...trigger, 'steps:', '  only:', ...step].join('\n'),
    );
  };
  const eventsOf = async (during: () => Promise<void>): Promise<string[]> => {
    const events: string[] = [];
    const sub = await vfs.subscribe!(() => ADMIN_ACCESS, (event) => void events.push(event.type), { pathPrefix: PIPELINE_DEFINITIONS_PATH });
    await during();
    await sub.unsubscribe();
    return [...new Set(events)];
  };
  const names = ['inline', 'pooled', 'filtered'];
  const define = async () => {
    for (const name of names) await run(`pipeline define /mods/thing/pipelines/${name}.yaml`);
  };
  const file = async (name: string, pipeline: string): Promise<string> => {
    await run(`mknode -t file --as "name=${name}" --as "mimetype=x/${pipeline}" /work/${name}`);
    await run(`chmod 644 /work/${name}`);
    return (await vfs.get(ADMIN_ACCESS, `/work/${name}`)).id;
  };
  const instance = async (pipeline: string, id: string): Promise<string | undefined> => {
    try {
      return (await vfs.get<PipelineInstanceAttrs>(ADMIN_ACCESS, `${PIPELINE_INSTANCES_PATH}/${pipeline}/${id}`)).attrs.status;
    } catch {
      return undefined;
    }
  };
  const step = async (pipeline: string, id: string) => (await vfs.get<PipelineStepAttrs>(ADMIN_ACCESS, `${PIPELINE_INSTANCES_PATH}/${pipeline}/${id}/steps/only`)).attrs;
  const triggersOf = async (id: string) => (await vfs.poolJobs(ADMIN_ACCESS, TRIGGERS)).filter((job) => job.dedupKey?.endsWith(`/${id}`)).map((job) => job.state);
  const waiting = (id: string) => waitFor(async () => (await triggersOf(id)).includes('ready'), 'the trigger waits in the pool');

  try {
    await run('mkdir -p /mods/thing/pipelines /mods/thing/bin /work');
    await writeFile('/mods/thing/bin/thing-step', 'test -e /tmp/thing-go || sleep 60');
    await writeFile('/mods/thing/bin/thing-wants', 'exit 0');
    await run('chmod 755 /mods/thing/bin/thing-step /mods/thing/bin/thing-wants');
    await run(`echo 'export PATH="$PATH:/mods/thing/bin"' >> /etc/bashrc`);
    await ship('inline', ['    command: thing-step']);
    await ship('pooled', ['    command: thing-step', '    pool: away-test', '    kind: thing']);
    await ship('filtered', ['    command: "true"'], ['  filter: thing-wants']);
    await define();
    await writeFile('/work/other.yaml', 'name: other\ntrigger:\n  event: updated\n  nodeType: file\n  match:\n    mimetype: x/other\nsteps:\n  only:\n    command: "true"');
    await run('pipeline define /work/other.yaml');

    let underWay = '';
    let queued = '';
    const came: Record<string, string> = {};

    await t.step('a start without it leaves its waiting triggers in the pool and its runs as they are', async () => {
      underWay = await file('under-way', 'inline');
      await waitFor(async () => await instance('inline', underWay) === 'running', 'the run is under way');
      await run('service stop pipeline-engine');
      queued = await file('queued', 'nothing');
      await vfs.poolAdd(ADMIN_ACCESS, TRIGGERS, {
        kind: 'inline',
        dedupKey: `inline/${queued}`,
        params: { pipelineName: 'inline', triggerPath: '/work/queued', nodeId: queued },
      });
      await run('mkfile /tmp/thing-go');
      await run('mv --no-relink /mods/thing /mods/gone');
      await run('service start pipeline-engine');

      // Work of another pipeline, newer than the held trigger, goes on.
      const other = await file('other', 'other');
      await waitFor(async () => await instance('other', other) === 'completed', 'the other pipeline runs');
      assertEquals(await triggersOf(queued), ['ready']);
      assertEquals([await instance('inline', underWay), (await step('inline', underWay)).status, (await step('inline', underWay)).attempts], ['running', 'running', 1]);
    });

    await t.step('what comes meanwhile is matched, also where its filter cannot be asked', async () => {
      for (const name of names) await waiting(came[name] = await file(`came-${name}`, name));
      for (const name of names) assertEquals(await instance(name, came[name]), undefined);
    });

    await t.step('a file changed while its run is held is folded into the run', async () => {
      await run('attrs /work/under-way -s nudge=1');
      const rerun = async () => (await vfs.get<PipelineInstanceAttrs>(ADMIN_ACCESS, `${PIPELINE_INSTANCES_PATH}/inline/${underWay}`)).attrs.rerun;
      await waitFor(async () => await rerun() !== undefined, 'the change is noted on the run');
    });

    await t.step("the YAML kept of it is an administrator's alone to read and write", async () => {
      await run('user-create eve && user-passwd eve --new-password secret1');
      const eve = await harness.createShellClient({ username: 'eve', password: 'secret1' });
      try {
        assertEquals((await eve.exec('cat /var/pipelines/kept/inline')).success, false);
        assertEquals((await eve.exec('echo x > /var/pipelines/kept/inline')).success, false);
      } finally {
        eve.close();
      }
    });

    await t.step('it cannot be started by hand, and the message names the file', async () => {
      assertStringIncludes((await client.exec('pipeline start inline /work/other')).error ?? '', '/mods/thing/pipelines/inline.yaml');
    });

    await t.step('all of it goes on once the file is back, with no run counted twice', async () => {
      // With nothing said to the engine, which looks for itself.
      await run('mv --no-relink /mods/gone /mods/thing');
      for (const [name, id] of [['inline', underWay], ['inline', queued], ['inline', came.inline], ['filtered', came.filtered]]) {
        await waitFor(async () => await instance(name, id) === 'completed', `${name}/${id} completes`);
      }
      // Run again for the change it was held through: a run of its own, on its first attempt.
      await waitFor(async () => (await step('inline', underWay)).attempts === 1 && await instance('inline', underWay) === 'completed', 'the change is processed');
      assertEquals((await step('inline', queued)).attempts, 1);
      await waitFor(async () => (await step('pooled', came.pooled)).status === 'waiting', 'the pooled step is in its pool');
    });

    await t.step('defining it again never leaves it undefined for a moment', async () => {
      assertEquals(await eventsOf(define), ['updated']);
    });

    await t.step('one that goes away while the engine runs loses no trigger to a filter that is gone with it', async () => {
      await run('mv --no-relink /mods/thing /mods/gone');
      const filtered = await file('late-filtered', 'filtered');
      await waiting(filtered);
      // Now the engine knows, and holds the others' work too.
      const inline = await file('late-inline', 'inline');
      await waiting(inline);
      const other = await file('other-late', 'other');
      await waitFor(async () => await instance('other', other) === 'completed', 'the other pipeline runs');
      for (const [name, id] of [['filtered', filtered], ['inline', inline]]) {
        assertEquals([await triggersOf(id), await instance(name, id)], [['ready'], undefined]);
      }
      await run('mv --no-relink /mods/gone /mods/thing');
      for (const [name, id] of [['filtered', filtered], ['inline', inline]]) {
        await waitFor(async () => await instance(name, id) === 'completed', `${name}/${id} completes`);
        assertEquals((await step(name, id)).attempts, 1);
      }
    });

    await t.step("a worker hands a pooled step's job back unrun, with its attempt", async () => {
      await run('mv --no-relink /mods/thing /mods/gone');
      await run('service stop pipeline-engine');
      const poolPath = `${POOLS_PATH}/away-test`;
      const job = async () => (await vfs.poolJobs(ADMIN_ACCESS, poolPath))[0];
      const { PoolWorker } = await import('../pool-worker.ts');
      let ran = 0;
      const tty = { runAndCapture: () => Promise.resolve({ code: ran++ * 0, stdout: '', stderr: '' }) };
      const worker = new PoolWorker(vfs, tty as never, { poolPath, kinds: ['thing'] });
      const before = (await job()).availableAt.getTime();
      await worker.start();
      try {
        await waitFor(async () => (await job()).state === 'ready' && (await job()).availableAt.getTime() > before, 'the job is handed back');
        assertEquals([ran, (await job()).attempts, (await step('pooled', came.pooled)).status], [0, 0, 'waiting']);
      } finally {
        await worker.stop();
      }
    });

    await t.step('heal passes over its failures, which take no place of the others', async () => {
      const fail = (pipeline: string, id: string, completedAt: number) =>
        vfs.update<PipelineInstanceAttrs>(ADMIN_ACCESS, `${PIPELINE_INSTANCES_PATH}/${pipeline}/${id}`, { attrs: { status: 'failed', completedAt } });
      const other = (await vfs.get(ADMIN_ACCESS, '/work/other')).id;
      await fail('inline', underWay, 1_000_000_000_000);
      await fail('other', other, 1_500_000_000_000);
      const report = await client.execJson<HealReport>('pipeline heal --limit 1');
      assertEquals([report.rerun, report.retired], [[`other/${other}`], 0]);
      assertStringIncludes(await client.execString('JSON_OUTPUT=0 pipeline heal'), 'inline');
    });

    await t.step('one defined without its YAML kept matches nothing, and its triggers wait all the same', async () => {
      await run(`rm ${PIPELINE_DEFINITIONS_PATH}/inline`);
      await run(`ln -s /mods/thing/pipelines/inline.yaml ${PIPELINE_DEFINITIONS_PATH}/inline`);
      await vfs.poolAdd(ADMIN_ACCESS, TRIGGERS, {
        kind: 'inline',
        dedupKey: `inline/${queued}`,
        params: { pipelineName: 'inline', triggerPath: '/work/queued', nodeId: queued },
      });
      await run('service start pipeline-engine');
      const other = await file('other-2', 'other');
      await waitFor(async () => await instance('other', other) === 'completed', 'the other pipeline runs');
      assertEquals((await triggersOf(queued)).filter((state) => state !== 'done'), ['ready']);
    });

    await t.step('the work of a module that depends on one that is away, through another too, waits for it', async () => {
      const installed = async (name: string, dependencies: Record<string, string>) => {
        await run(`mkdir -p ${MOD_INSTALL_PATH}/${name}/pipelines ${MOD_PATH}`);
        await writeFile(`${MOD_INSTALL_PATH}/${name}/mod.json`, JSON.stringify({ name, version: '0.1.0', dependencies }));
        await run(`ln -s ${MOD_INSTALL_PATH}/${name} ${MOD_PATH}/${name}`);
      };
      await installed('base', {});
      await installed('middle', { base: '^0.1.0' });
      await installed('top', { middle: '^0.1.0' });
      for (const [module, name] of [['middle', 'direct'], ['top', 'through']]) {
        const yaml = `${MOD_PATH}/${module}/pipelines/${name}.yaml`;
        await writeFile(yaml, `name: ${name}\ntrigger:\n  event: updated\n  nodeType: file\n  match:\n    mimetype: x/${name}\nsteps:\n  only:\n    command: "true"`);
        await run(`pipeline define ${yaml}`);
      }
      const failed = await file('failed', 'direct');
      await waitFor(async () => await instance('direct', failed) === 'completed', 'a run with every module there');
      await vfs.update<PipelineInstanceAttrs>(ADMIN_ACCESS, `${PIPELINE_INSTANCES_PATH}/direct/${failed}`, { attrs: { status: 'failed', completedAt: 1_000_000_000_000 } });

      await run('service stop pipeline-engine');
      await run(`mv --no-relink ${MOD_INSTALL_PATH}/base ${MOD_INSTALL_PATH}/.base-away`);
      await run('service start pipeline-engine');
      const held = { direct: await file('held-direct', 'direct'), through: await file('held-through', 'through') };
      for (const [name, id] of Object.entries(held)) {
        await waiting(id);
        assertEquals(await instance(name, id), undefined);
      }
      assertEquals((await client.execJson<HealReport>('pipeline heal')).rerun.includes(`direct/${failed}`), false);

      // A pooled step's worker asks the same, and a read that fails is no answer.
      const definition = `${PIPELINE_DEFINITIONS_PATH}/through`;
      assertStringIncludes(await definitionAway(vfs, definition) ?? '', "'base'");
      for (const [method, path] of [['open', `${MOD_PATH}/middle/mod.json`], ['get', `${MOD_PATH}/base`]]) {
        const failing = new Proxy(vfs, {
          get: (target, key) => {
            const value = Reflect.get(target, key);
            if (typeof value !== 'function') return value;
            return (...args: unknown[]) => key === method && args[1] === path ? Promise.reject(new Error('connection lost')) : value.apply(target, args);
          },
        });
        await assertRejects(() => definitionAway(failing, definition), Error, 'connection lost');
      }

      await run(`mv --no-relink ${MOD_INSTALL_PATH}/.base-away ${MOD_INSTALL_PATH}/base`);
      for (const [name, id] of Object.entries(held)) await waitFor(async () => await instance(name, id) === 'completed', `${name} completes`);
      assertEquals((await client.execJson<HealReport>('pipeline heal')).rerun.includes(`direct/${failed}`), true);
    });

    await t.step('undefining it lets its waiting triggers go', async () => {
      await run('pipeline undefine inline');
      await waitFor(async () => !(await triggersOf(queued)).includes('ready'), 'the trigger is dropped');
    });
  } finally {
    client.close();
    await harness.stop();
  }
});
