/**
 * Service lifecycle: add, enable, start, status, stop, restart, remove,
 * exercised through the service commands against a fixture service.
 */

import { assertEquals, assertStringIncludes } from '@std/assert';
import type { HealthAnswer, ServiceEntry } from '../../../lib/api/system.ts';
import { ADMIN_ACCESS } from '../../../lib/access/mod.ts';
import { SERVICES_PATH } from '../../../lib/paths.ts';
import { SystemTestHarness, testCommands } from '../../../testing/mod.ts';
import { NODE_TYPE_LOG } from '../../../vfs/types/log.ts';
import type { SessionAttrs } from '../../../vfs/types/session.ts';
import { PATIENCE_MS } from '../../../testing/patience.ts';
import type { CmdFunction } from '../../exec/types.ts';

const harness = new SystemTestHarness({ ssh: false, boot: true });

async function waitFor(predicate: () => boolean | Promise<boolean>, what: string, timeoutMs = PATIENCE_MS): Promise<void> {
  const start = Date.now();
  while (!await predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

Deno.test({
  name: 'service lifecycle',
  sanitizeResources: false,
  sanitizeOps: false,
}, async (t) => {
  const { vfs, cem } = await harness.start();
  const client = await harness.createShellClient();
  const cmd = testCommands(client);

  try {
    // Fixture: a long-running service that writes a heartbeat marker on start
    await client.exec('mkdir -p /opt/fixture-svc');
    await client.exec('mkfile /opt/fixture-svc/start.sh && chmod 755 /opt/fixture-svc/start.sh');
    await client.exec('mkfile /opt/fixture-svc/config.json');
    {
      const handle = await vfs.open(ADMIN_ACCESS, '/opt/fixture-svc/start.sh', { mode: 'w' });
      try {
        await handle.write(
          new TextEncoder().encode(
            'echo "fixture stdout"\necho "fixture stderr" >&2\nuuid >> /tmp/fixture-heartbeat\necho "${CFG_FIXTURE_MODE:-unset}" >> /tmp/fixture-mode\nsleep 3600\n',
          ),
        );
      } finally {
        await handle.close();
      }
    }
    {
      const handle = await vfs.open(ADMIN_ACCESS, '/opt/fixture-svc/config.json', { mode: 'w' });
      try {
        await handle.write(new TextEncoder().encode(JSON.stringify({
          restartPolicy: 'on-failure',
          stopTimeout: 500,
          statusCommand: 'echo "captioning on CPU (json=$JSON_OUTPUT)"',
        })));
      } finally {
        await handle.close();
      }
    }

    await t.step('service add registers the service', async () => {
      await cmd.shouldSucceed('service add fixture-svc /opt/fixture-svc');

      const list = await client.execString('service list');
      assertStringIncludes(list, 'fixture-svc');
    });

    await t.step('service-list says core ships its own services and nobody this hand-added one', async () => {
      const services = await client.execJson<ServiceEntry[]>('service-list');
      assertEquals(services.find((service) => service.name === 'tmp-sweeper')?.module, 'core');
      assertEquals(services.find((service) => service.name === 'fixture-svc')?.module, undefined);
    });

    await t.step('service add is idempotent and can re-point the service', async () => {
      await cmd.shouldSucceed('service add fixture-svc /opt/fixture-svc');

      await client.exec('mkdir -p /opt/fixture-svc-v2');
      await client.exec('ln -s /opt/fixture-svc/start.sh /opt/fixture-svc-v2/start.sh');
      await client.exec('ln -s /opt/fixture-svc/config.json /opt/fixture-svc-v2/config.json');
      await cmd.shouldSucceed('service add fixture-svc /opt/fixture-svc-v2');

      const link = await vfs.get(ADMIN_ACCESS, '/etc/services/available/fixture-svc', {
        follow: false,
      });
      assertEquals(link.props.softlink, '/opt/fixture-svc-v2');
    });

    await t.step('service start requires enable first', async () => {
      await cmd.shouldFail('service start fixture-svc');
    });

    await t.step('service start runs the script once enabled', async () => {
      await cmd.shouldSucceed('service enable fixture-svc');
      await cmd.shouldSucceed('service start fixture-svc');

      const status = await client.execJson<{ status: string; stdoutLog: string; stderrLog: string }>('service status fixture-svc');
      assertEquals(status.status, 'running');
      assertEquals(status.stdoutLog, '/var/logs/services/fixture-svc/stdout.log');
      assertEquals(status.stderrLog, '/var/logs/services/fixture-svc/stderr.log');

      const instance = harness.serviceManager?.get('fixture-svc');
      assertEquals(instance?.config.restartPolicy, 'on-failure');
      assertEquals(instance?.config.stopTimeout, 500);

      const beats = (await client.execString('cat /tmp/fixture-heartbeat')).trim().split('\n');
      assertEquals(beats.length, 1);
    });

    await t.step('service output uses tail-able log nodes under /var/logs', async () => {
      const stdout = '/var/logs/services/fixture-svc/stdout.log';
      const stderr = '/var/logs/services/fixture-svc/stderr.log';

      await waitFor(async () => (await client.execString(`tail -n 1 ${stdout}`)).includes('fixture stdout'), 'service stdout log');
      await waitFor(async () => (await client.execString(`tail -n 1 ${stderr}`)).includes('fixture stderr'), 'service stderr log');

      assertEquals((await vfs.get(ADMIN_ACCESS, stdout)).type, NODE_TYPE_LOG);
      assertEquals((await vfs.get(ADMIN_ACCESS, stderr)).type, NODE_TYPE_LOG);
      assertEquals(await vfs.exists(ADMIN_ACCESS, '/etc/services/logs/fixture-svc'), false);
      assertEquals((await client.execString(`tail -n 1 ${stdout}`)).trim(), 'fixture stdout');
      assertEquals((await client.execString(`tail -n 1 ${stderr}`)).trim(), 'fixture stderr');
    });

    await t.step('service-list --detail carries the line the service reports about itself', async () => {
      const services = await client.execJson<ServiceEntry[]>('service-list --detail');
      const fixture = services.find((service) => service.name === 'fixture-svc');

      // `running` is all the manager knows; the detail is the service's own line.
      //
      // `json=0`: the list runs with JSON_OUTPUT=1 and the shell passes the environment
      // down, so the status command runs with JSON mode forced off, or a command that
      // honours it would answer with a serialized object.
      assertEquals(fixture?.detail, 'captioning on CPU (json=0)');
      // Every other service declares no statusCommand, so it reports nothing rather than ''.
      for (const service of services) {
        if (service.name !== 'fixture-svc') assertEquals(service.detail, undefined);
      }

      // Without the flag nothing is asked: a plain listing must not run every probe.
      const plain = await client.execJson<ServiceEntry[]>('service-list');
      assertEquals(plain.find((service) => service.name === 'fixture-svc')?.detail, undefined);
    });

    await t.step('service restart runs the script again', async () => {
      await cmd.shouldSucceed('service restart fixture-svc');

      const status = await client.execString('service status fixture-svc');
      assertStringIncludes(status, 'running');

      const beats = (await client.execString('cat /tmp/fixture-heartbeat')).trim().split('\n');
      assertEquals(beats.length, 2);

      // The interrupted old process may report failure. Its exit must not
      // restart or replace the new instance after the explicit restart returns.
      await new Promise((resolve) => setTimeout(resolve, 1200));
      const settledBeats = (await client.execString('cat /tmp/fixture-heartbeat')).trim().split('\n');
      assertEquals(settledBeats.length, 2);
    });

    await t.step('a restart takes its settings from the files, not from the shell that asks', async () => {
      // A shell opened while a setting was set still exports it after the setting is cleared.
      await cmd.shouldSucceed('export CFG_FIXTURE_MODE=cleared; service restart fixture-svc');
      assertEquals((await client.execString('tail -n 1 /tmp/fixture-mode')).trim(), 'unset');

      await client.exec(`echo "export CFG_FIXTURE_MODE='set'" >> /etc/config`);
      await cmd.shouldSucceed('service restart fixture-svc');
      assertEquals((await client.execString('tail -n 1 /tmp/fixture-mode')).trim(), 'set');
    });

    await t.step('a session kept from an older release gets the access of the system, hidden nodes included', async () => {
      const sessionPath = `${SERVICES_PATH}/sessions/fixture-svc/session`;
      const secret = (await vfs.get<SessionAttrs>(ADMIN_ACCESS, sessionPath)).attrs.secret;
      await cmd.shouldSucceed('service stop fixture-svc');
      await vfs.update<SessionAttrs>(ADMIN_ACCESS, sessionPath, { attrs: { access: { uid: 0, gid: 0, gids: [0] } } });

      await cmd.shouldSucceed('service start fixture-svc');

      const session = await vfs.get<SessionAttrs>(ADMIN_ACCESS, sessionPath);
      assertEquals(session.attrs.access, { uid: 0, gid: 0, gids: [0], seesHidden: true });
      assertEquals(session.attrs.secret, secret);
      assertEquals(harness.serviceManager?.get('fixture-svc')?.shell.getAccess().seesHidden, true);
    });

    await t.step('service stop halts the service', async () => {
      await cmd.shouldSucceed('service stop fixture-svc');

      const status = await client.execString('service status fixture-svc');
      assertEquals(status.includes('running'), false, status);

      // on-failure applies to crashes, not the non-zero exit an interrupted
      // command can produce during an intentional stop.
      await new Promise((resolve) => setTimeout(resolve, 1200));
      assertEquals(harness.serviceManager?.getStatus('fixture-svc'), 'stopped');
    });

    await t.step('a stopped service is not asked for a detail', async () => {
      const services = await client.execJson<ServiceEntry[]>('service-list --detail');
      const fixture = services.find((service) => service.name === 'fixture-svc');

      // It still declares a statusCommand; it is simply not running, and probing a service an
      // operator has deliberately stopped is work the dashboard has no business doing.
      assertEquals(fixture?.status, 'stopped');
      assertEquals(fixture?.detail, undefined);
    });

    await t.step('disable clears the enabled flag', async () => {
      await cmd.shouldSucceed('service disable fixture-svc');
      const after = await client.execJson<{ enabled: boolean }>('service status fixture-svc');
      assertEquals(after.enabled, false);
    });

    await t.step('service remove deregisters it', async () => {
      await cmd.shouldSucceed('service remove fixture-svc');

      const list = await client.execString('service list');
      assertEquals(list.includes('fixture-svc'), false, list);
    });

    await t.step('on-failure restarts crashes and stops at maxRestarts', async () => {
      await client.exec('mkdir -p /opt/crashing-svc');
      await client.exec('mkfile /opt/crashing-svc/start.sh && chmod 755 /opt/crashing-svc/start.sh');
      await client.exec('mkfile /opt/crashing-svc/config.json');

      const startHandle = await vfs.open(ADMIN_ACCESS, '/opt/crashing-svc/start.sh', { mode: 'w' });
      try {
        await startHandle.write(new TextEncoder().encode('uuid >> /tmp/crashing-heartbeat\nfalse\n'));
      } finally {
        await startHandle.close();
      }

      const configHandle = await vfs.open(ADMIN_ACCESS, '/opt/crashing-svc/config.json', { mode: 'w' });
      try {
        await configHandle.write(new TextEncoder().encode(JSON.stringify({
          restartPolicy: 'on-failure',
          maxRestarts: 2,
          restartWindow: 10000,
        })));
      } finally {
        await configHandle.close();
      }

      await cmd.shouldSucceed('service add crashing-svc /opt/crashing-svc');
      await cmd.shouldSucceed('service enable crashing-svc');
      await cmd.shouldSucceed('service start crashing-svc');

      await waitFor(() => {
        const instance = harness.serviceManager?.get('crashing-svc');
        // `failed` is also the state during the retry delay, which `restarting` tells apart.
        return instance?.status === 'failed' && !instance.restarting && instance.restartCount === 2;
      }, 'crashing service to exhaust its restart limit');

      const beats = (await client.execString('cat /tmp/crashing-heartbeat')).trim().split('\n');
      assertEquals(beats.length, 3);

      const instance = harness.serviceManager?.get('crashing-svc');
      assertEquals(instance?.status, 'failed');
      assertEquals(instance?.restartCount, 2);

      const failedCheck = async () => (await client.execJson<HealthAnswer>('health')).checks.filter((check) => check.name === 'service crashing-svc');
      const [check] = await failedCheck();
      assertEquals(check?.state, 'fail');
      assertStringIncludes(check.reason, 'exit code 1');
      assertStringIncludes(check.reason, '/var/logs/services/crashing-svc/stderr.log');

      // A service that is switched off is nobody's problem
      await cmd.shouldSucceed('service disable crashing-svc');
      assertEquals(await failedCheck(), []);
      await cmd.shouldSucceed('service enable crashing-svc');

      // Replace the failed fixture with a stoppable process so teardown also
      // exercises recovery from a terminal failed state without leaving a
      // stale instance in the harness.
      const replacement = await vfs.open(ADMIN_ACCESS, '/opt/crashing-svc/start.sh', { mode: 'w' });
      try {
        await replacement.write(new TextEncoder().encode('sleep 3600\n'));
      } finally {
        await replacement.close();
      }
      await cmd.shouldSucceed('service restart crashing-svc');
      assertEquals(await failedCheck(), []);
      await cmd.shouldSucceed('service stop crashing-svc');

      await cmd.shouldSucceed('service disable crashing-svc');
      await cmd.shouldSucceed('service remove crashing-svc');
    });

    await t.step('a restart whose start throws is tried again, within the limit, and a stop ends the wait for it', async () => {
      const manager = harness.serviceManager!;
      const stderrLog = '/var/logs/services/flaky-svc/stderr.log';
      await client.exec('mkdir -p /opt/flaky-svc');
      await client.exec('mkfile /opt/flaky-svc/start.sh && chmod 755 /opt/flaky-svc/start.sh');
      await client.exec('mkfile /opt/flaky-svc/config.json');
      // A plain file where the log node belongs makes every start after this one throw, until it is gone
      const failing = `rm ${stderrLog}\nmkfile ${stderrLog}\nfalse\n`;
      await vfs.rewrite(ADMIN_ACCESS, '/opt/flaky-svc/start.sh', () => failing);
      // The window gives each delay a second and no more
      const config = (maxRestarts: number, restartWindow: number) =>
        vfs.rewrite(ADMIN_ACCESS, '/opt/flaky-svc/config.json', () => JSON.stringify({ restartPolicy: 'on-failure', maxRestarts, restartWindow }));
      await config(1000, 1_000_000);

      await cmd.shouldSucceed('service add flaky-svc /opt/flaky-svc');
      await cmd.shouldSucceed('service enable flaky-svc');
      await cmd.shouldSucceed('service start flaky-svc');

      await waitFor(() => (manager.get('flaky-svc')?.restartCount ?? 0) >= 2, 'a second attempt after a start that threw');
      assertEquals(manager.get('flaky-svc')?.restarting, true);
      // Asking for a start that throws too does not end the wait
      await cmd.shouldFail('service restart flaky-svc');
      assertEquals(manager.get('flaky-svc')?.restarting, true);
      assertStringIncludes((await client.exec('service remove flaky-svc')).error ?? '', 'is running, stop it first');

      // What the start failed on is mended, and nobody starts the service
      await vfs.rewrite(ADMIN_ACCESS, '/opt/flaky-svc/start.sh', () => 'sleep 3600\n');
      await client.exec(`rm ${stderrLog}`);
      await waitFor(() => manager.getStatus('flaky-svc') === 'running', 'the service to run again');
      assertEquals(manager.get('flaky-svc')?.config.maxRestarts, 1000);
      await cmd.shouldSucceed('service stop flaky-svc');

      // The limit holds for starts that throw
      await vfs.rewrite(ADMIN_ACCESS, '/opt/flaky-svc/start.sh', () => failing);
      await config(2, 600_000);
      await cmd.shouldSucceed('service start flaky-svc');
      await waitFor(() => {
        const instance = manager.get('flaky-svc');
        return instance?.status === 'failed' && !instance.restarting && instance.restartCount === 2;
      }, 'the restart limit');
      const { checks } = await client.execJson<HealthAnswer>('health');
      assertStringIncludes(checks.find((check) => check.name === 'service flaky-svc')?.reason ?? '', 'could not be started');
      assertStringIncludes(await client.execString('JSON_OUTPUT=0 service-status flaky-svc'), 'Status: failed');

      // A stop during the delay, here the five seconds before the second restart
      await client.exec(`rm ${stderrLog}`);
      await cmd.shouldSucceed('service start flaky-svc');
      await waitFor(() => manager.get('flaky-svc')?.restartCount === 2, 'the wait for the second restart');
      const waiting = manager.get('flaky-svc')!;
      const listed = async () => {
        const entry = (await client.execJson<ServiceEntry[]>('service-list')).find((service) => service.name === 'flaky-svc');
        return [entry?.status, entry?.restarting];
      };
      assertEquals(await listed(), ['failed', true]);
      assertStringIncludes(await client.execString('JSON_OUTPUT=0 service-list'), 'restarting');
      assertStringIncludes(await client.execString('JSON_OUTPUT=0 service-status flaky-svc'), 'Status: restarting');
      await cmd.shouldSucceed('service stop flaky-svc');
      assertEquals(await listed(), ['stopped', undefined]);
      assertEquals(waiting.hangup.signal.aborted, true);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assertEquals(manager.get('flaky-svc'), undefined);

      // Disabling it during the delay calls the restart off too
      await client.exec(`rm ${stderrLog}`);
      await cmd.shouldSucceed('service start flaky-svc');
      await waitFor(() => manager.get('flaky-svc')?.restartCount === 2, 'the wait for the second restart');
      const disabled = manager.get('flaky-svc')!;
      await cmd.shouldSucceed('service disable flaky-svc');
      assertEquals(await listed(), ['stopped', undefined]);
      assertEquals(disabled.hangup.signal.aborted, true);

      // Disabling it as the restart begins stops what was started: the restart is held at reading its config
      await client.exec(`rm ${stderrLog}`);
      await cmd.shouldSucceed('service enable flaky-svc');
      await cmd.shouldSucceed('service start flaky-svc');
      await waitFor(() => manager.get('flaky-svc')?.restarting === true, 'the wait for the first restart');
      await vfs.rewrite(ADMIN_ACCESS, '/opt/flaky-svc/start.sh', () => 'sleep 3600\n');
      await client.exec(`rm ${stderrLog}`);
      const reading = Promise.withResolvers<void>();
      const read = Promise.withResolvers<void>();
      const open = vfs.open;
      vfs.open = async (...args) => {
        if (args[1] === `${SERVICES_PATH}/available/flaky-svc/config.json`) {
          reading.resolve();
          await read.promise;
        }
        return await open.apply(vfs, args);
      };
      try {
        await reading.promise;
        const disabling = cmd.shouldSucceed('service disable flaky-svc');
        await waitFor(async () => !await vfs.exists(ADMIN_ACCESS, `${SERVICES_PATH}/enabled/flaky-svc`, { follow: false }), 'the disable');
        read.resolve();
        await disabling;
      } finally {
        read.resolve();
        vfs.open = open;
      }
      assertEquals(await listed(), ['stopped', undefined]);
      await cmd.shouldSucceed('service remove flaky-svc');
    });

    await t.step('a service that fails after it was disabled is not restarted', async () => {
      const manager = harness.serviceManager!;
      await client.exec('mkdir -p /opt/disabled-svc && echo "uuid >> /tmp/disabled-starts; sleep 3600; false" > /opt/disabled-svc/start.sh');
      await client.exec(`echo '{"restartPolicy":"on-failure"}' > /opt/disabled-svc/config.json`);
      await cmd.shouldSucceed('service add disabled-svc /opt/disabled-svc');
      await cmd.shouldSucceed('service enable disabled-svc');
      await cmd.shouldSucceed('service start disabled-svc');
      await waitFor(async () => (await client.exec('test -s /tmp/disabled-starts')).success, 'the first start');

      // Disabling leaves a running service running
      await cmd.shouldSucceed('service disable disabled-svc');
      const instance = manager.get('disabled-svc')!;
      assertEquals(instance.status, 'running');

      await cem.signal(instance.shell.name, 'SIGTERM');
      await waitFor(() => instance.status === 'failed' && instance.restarting === false, 'the restart to be given up');
      assertEquals(manager.get('disabled-svc'), instance);
      assertEquals((await client.execString('cat /tmp/disabled-starts')).trim().split('\n').length, 1);
      await cmd.shouldSucceed('service remove disabled-svc');
    });

    await t.step('a start that throws leaves the service failed, and in health', async () => {
      await client.exec('mkdir -p /opt/unstartable-svc /var/logs/services/unstartable-svc');
      await client.exec('mkfile /opt/unstartable-svc/start.sh && chmod 755 /opt/unstartable-svc/start.sh');
      // A plain file where the log node belongs makes the start itself throw
      await client.exec('mkfile /var/logs/services/unstartable-svc/stderr.log');
      await cmd.shouldSucceed('service add unstartable-svc /opt/unstartable-svc');
      await cmd.shouldSucceed('service enable unstartable-svc');
      await cmd.shouldFail('service start unstartable-svc');

      assertEquals((await client.execJson<{ status: string }>('service status unstartable-svc')).status, 'failed');
      const { checks } = await client.execJson<HealthAnswer>('health');
      assertStringIncludes(checks.find((check) => check.name === 'service unstartable-svc')?.reason ?? '', 'could not be started');

      await cmd.shouldSucceed('service disable unstartable-svc');
      await cmd.shouldSucceed('service remove unstartable-svc');
    });

    await t.step('an enabled service whose files are missing is failed, and in health, until they are back', async () => {
      const checkOf = async () => (await client.execJson<HealthAnswer>('health')).checks.find((check) => check.name === 'service bare-svc');
      const statusOf = async () => (await client.execJson<ServiceEntry[]>('service-list')).find((service) => service.name === 'bare-svc')?.status;
      await client.exec('mkdir -p /opt/bare-svc && echo "sleep 3600" > /opt/bare-svc/start.sh');
      await cmd.shouldSucceed('service add bare-svc /opt/bare-svc');
      await cmd.shouldSucceed('service enable bare-svc');

      await cmd.shouldSucceed('rm /opt/bare-svc/start.sh');
      await cmd.shouldSucceed('service start-all');
      assertEquals(await statusOf(), 'failed');
      assertStringIncludes((await checkOf())?.reason ?? '', 'could not be started');

      await client.exec('echo "sleep 3600" > /opt/bare-svc/start.sh');
      await cmd.shouldSucceed('service start bare-svc');
      assertEquals([await statusOf(), await checkOf()], ['running', undefined]);
      await cmd.shouldSucceed('service stop bare-svc');

      await cmd.shouldSucceed('rm -rf /opt/bare-svc');
      assertStringIncludes((await client.exec('service start bare-svc')).error ?? '', 'leads nowhere');
      assertEquals([await statusOf(), (await checkOf())?.state], ['failed', 'fail']);

      await cmd.shouldSucceed('service disable bare-svc');
      assertEquals(await checkOf(), undefined);
      await cmd.shouldSucceed('service remove bare-svc');
      assertEquals(harness.serviceManager?.get('bare-svc'), undefined);

      await cmd.shouldFail('service restart no-such-svc');
      assertEquals(harness.serviceManager?.get('no-such-svc'), undefined);
    });

    await t.step('stopping a loop service ends the loop, not just the command it is in', async () => {
      // A pass, then a long sleep, forever. The stop ends the loop rather than
      // only the sleep, so it returns without waiting out the force-stop grace.
      await client.exec('mkdir -p /opt/loop-svc');
      await client.exec('mkfile /opt/loop-svc/start.sh && chmod 755 /opt/loop-svc/start.sh');
      await client.exec('mkfile /opt/loop-svc/config.json');

      const startHandle = await vfs.open(ADMIN_ACCESS, '/opt/loop-svc/start.sh', { mode: 'w' });
      try {
        await startHandle.write(new TextEncoder().encode('while true; do\n  uuid >> /tmp/loop-heartbeat\n  sleep 3600\ndone\n'));
      } finally {
        await startHandle.close();
      }

      const configHandle = await vfs.open(ADMIN_ACCESS, '/opt/loop-svc/config.json', { mode: 'w' });
      try {
        await configHandle.write(new TextEncoder().encode(JSON.stringify({ restartPolicy: 'on-failure', stopTimeout: 5000 })));
      } finally {
        await configHandle.close();
      }

      await cmd.shouldSucceed('service add loop-svc /opt/loop-svc');
      await cmd.shouldSucceed('service enable loop-svc');
      await cmd.shouldSucceed('service start loop-svc');
      await waitFor(async () => (await client.exec('test -s /tmp/loop-heartbeat')).success, 'the first pass');

      const started = Date.now();
      await cmd.shouldSucceed('service stop loop-svc');
      const elapsed = Date.now() - started;

      // Well inside the grace: a stop that had to be forced takes at least all of it.
      assertEquals(elapsed < 2500, true, `service stop took ${elapsed}ms`);
      assertEquals(harness.serviceManager?.getStatus('loop-svc'), 'stopped');
      // The loop did not get another pass in on its way out.
      await new Promise((resolve) => setTimeout(resolve, 300));
      const beats = (await client.execString('cat /tmp/loop-heartbeat')).trim().split('\n');
      assertEquals(beats.length, 1);

      await cmd.shouldSucceed('service disable loop-svc');
      await cmd.shouldSucceed('service remove loop-svc');
    });

    await t.step('stopping a service that waits for its background workers stops them, and ends once they have', async () => {
      await client.exec('mkdir -p /opt/workers-svc');
      await client.exec('mkfile /opt/workers-svc/start.sh && chmod 755 /opt/workers-svc/start.sh');
      await client.exec('mkfile /opt/workers-svc/config.json');
      await vfs.rewrite(
        ADMIN_ACCESS,
        '/opt/workers-svc/start.sh',
        () => 'worker() {\n  sleep 3600\n}\nsleep 3600 &\nworker &\necho waiting >> /tmp/workers\nwait -n\nexit 1\n',
      );
      // A grace far longer than the bound below, so a stop that had to be forced shows
      await vfs.rewrite(ADMIN_ACCESS, '/opt/workers-svc/config.json', () => JSON.stringify({ restartPolicy: 'on-failure', stopTimeout: 60_000 }));

      await cmd.shouldSucceed('service add workers-svc /opt/workers-svc');
      await cmd.shouldSucceed('service enable workers-svc');
      await cmd.shouldSucceed('service start workers-svc');
      await waitFor(async () => (await client.exec('test -s /tmp/workers')).success, 'the workers to start');

      const { shell } = harness.serviceManager!.get('workers-svc')!;
      const running = () => cem.states().filter((state) => state.state === 'running' && state.opts?.tty === shell);
      await waitFor(() => running().filter((state) => state.name === 'sleep').length === 2, 'both workers to sleep');

      // A third job that takes longer to put its work away than a closing shell gives
      let putAway = false;
      const slow: CmdFunction = async (command) => {
        await new Promise<void>((resolve) => command.onSignal(() => resolve()));
        await new Promise((resolve) => setTimeout(resolve, 1000));
        putAway = true;
        return 0;
      };
      slow.spec = { name: 'slow-worker', description: 'a worker slow to stop', args: [], flags: [] };
      const { opts } = running().find((state) => state.name === 'bg')!;
      const ctx = opts!.ctx.subContext(true);
      ctx.setEnv({ TTY_NAME: shell.name });
      await cem.spawnDynamic(slow, { ...opts!, ctx, forground: false });

      const started = Date.now();
      await cmd.shouldSucceed('service stop workers-svc');
      const elapsed = Date.now() - started;

      assertEquals(putAway, true);
      assertEquals(running(), []);
      assertEquals(elapsed < 30_000, true, `service stop took ${elapsed}ms`);

      await cmd.shouldSucceed('service disable workers-svc');
      await cmd.shouldSucceed('service remove workers-svc');
    });
  } finally {
    client.close();
    await harness.stop();
  }
});
