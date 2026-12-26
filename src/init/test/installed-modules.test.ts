/**
 * The modules `mod install` installed live in a folder of the host's, which boot mounts read-write
 * at MOD_INSTALL_PATH and links into MOD_PATH: an instance started on a new store, as a new
 * container is, finds and sets up the ones already there, and fetches the ones the deployment
 * asks for (`INSTALL_MODULES`) that are not. One whose folder is away for a start stays installed.
 */

import { assertEquals, assertStringIncludes } from '@std/assert';
import { basename, join } from '@std/path';
import type { HealthCheck, ModuleEntry, ServiceEntry } from '../../lib/api/mod.ts';
import { MODULE_API_VERSION } from '../../modules/mod.ts';
import { FakeForge, moduleFiles } from '../../testing/fake-forge.ts';
import { createTestContext, PATIENCE_MS } from '../../testing/mod.ts';

const folder = await Deno.makeTempDir({ prefix: 'ein-installed-modules-' });
await Deno.mkdir(join(folder, 'hello', 'bin'), { recursive: true });
await Deno.writeTextFile(join(folder, 'hello', 'mod.json'), JSON.stringify({ name: 'hello', version: '1.0.0', coreApi: `^${MODULE_API_VERSION}` }));
await Deno.writeTextFile(join(folder, 'hello', 'bin', 'hello'), '#!bash\necho "hello from the folder"\n', { mode: 0o755 });
for (const service of ['hello-svc', 'hello-other']) {
  await Deno.mkdir(join(folder, 'hello', 'services', service), { recursive: true });
  await Deno.writeTextFile(join(folder, 'hello', 'services', service, 'start.sh'), 'echo up\n');
}
await Deno.mkdir(join(folder, 'hello', 'etc', 'thing.d'), { recursive: true });
await Deno.writeTextFile(join(folder, 'hello', 'etc', 'thing.d', 'note'), 'hello\n');
await Deno.mkdir(join(folder, 'hello', 'ui'));
await Deno.writeTextFile(join(folder, 'hello', 'ui', 'nav.json'), '{"sidebar":[]}');
await Deno.mkdir(join(folder, 'hello', 'pipelines'));
await Deno.writeTextFile(
  join(folder, 'hello', 'pipelines', 'hello-flow.yaml'),
  'name: hello-flow\ntrigger:\n  event: created\n  nodeType: hello\nsteps:\n  greet:\n    command: echo hello\n',
);
// What an install cut short leaves, and anything else that is no module, is not linked.
await Deno.mkdir(join(folder, '.staging-cut-short'));
await Deno.writeTextFile(join(folder, 'notes.txt'), 'not a module');

const forge = new FakeForge();
forge.start();
await forge.publish('acme', 'module-fetched', moduleFiles('fetched', '1.0.0', 'fetched at boot'));

const testCtx = createTestContext({
  boot: true,
  env: { EXTERNAL_MODULE_INSTALL_PATH: folder, INSTALL_MODULES: 'hello fetched', CFG_MODULE_SOURCES: forge.url('acme') },
});

Deno.test({ name: 'installed modules', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  await testCtx.setup();
  const admin = await testCtx.server.createShellClient();
  try {
    await t.step('a module in the folder is linked and set up at boot', async () => {
      assertEquals((await admin.execJson<{ softlink?: string }>('props -L $MOD_PATH/hello')).softlink, '/var/lib/modules/hello');
      assertEquals((await admin.execString('JSON_OUTPUT=0 $MOD_PATH/hello/bin/hello')).trim(), 'hello from the folder');
      assertEquals((await admin.execJson<ModuleEntry[]>('mod-list')).find((module) => module.name === 'hello')?.setup?.ok, true);
      assertEquals((await admin.execJson<string[]>('ls $MOD_PATH')).filter((name) => name !== 'hello' && name !== 'fetched'), []);
    });

    await t.step('a module the deployment asks for is fetched into the folder and set up; one there already is left alone', async () => {
      assertEquals((await admin.execString('JSON_OUTPUT=0 $MOD_PATH/fetched/bin/fetched')).trim(), 'fetched at boot');
      assertEquals(JSON.parse(await Deno.readTextFile(join(folder, 'fetched', 'mod.json'))).name, 'fetched');
      const modules = await admin.execJson<ModuleEntry[]>('mod-list');
      assertEquals(modules.find((module) => module.name === 'fetched')?.setup?.ok, true);
      assertEquals(modules.find((module) => module.name === 'hello')?.installed, undefined);
    });

    await t.step("what is written there is the host's folder", async () => {
      await admin.execString('echo kept > $MOD_INSTALL_PATH/hello/written');
      assertEquals((await Deno.readTextFile(join(folder, 'hello', 'written'))).trim(), 'kept');
    });

    // `mod setup --all` is what boot runs once it has linked the modules that are there.
    await t.step('one whose folder is away for a start keeps its groups, its links and what was disabled, and says why it does not work', async () => {
      await admin.execString('group-create readers && mod groups hello readers && service disable hello-svc');
      const registered = async () => ({
        groups: await admin.execString('cat /etc/modules/hello.groups'),
        path: (await admin.execString('cat /etc/bashrc.d/readers')).includes('/usr/modules/hello/bin'),
        everyone: (await admin.execString('cat /etc/bashrc')).includes('/usr/modules/hello/bin'),
        dropIn: (await admin.execJson<{ softlink?: string }>('props -L /etc/thing.d/hello')).softlink,
        nav: (await admin.execJson<{ softlink?: string }>('props -L /groups/readers/.ui/nav.d/hello.json')).softlink,
        pipeline: (await admin.execJson<{ softlink?: string }>('props -L /var/pipelines/definitions/hello-flow')).softlink,
        enabled: (await admin.execJson<ServiceEntry[]>('service-list')).filter((service) => service.name.startsWith('hello-')).map((
          service,
        ) => [service.name, service.enabled]).sort(),
      });
      const before = await registered();
      assertEquals([before.groups.trim(), before.path, before.everyone, before.dropIn], ['readers', true, false, '/usr/modules/hello/etc/thing.d']);
      assertEquals(before.enabled, [['hello-other', true], ['hello-svc', false]]);

      await Deno.rename(join(folder, 'hello'), join(folder, '..', `away-${basename(folder)}`));
      const checks = async () => (await admin.execJson<{ checks: HealthCheck[] }>('health')).checks.filter((check) => check.state === 'fail').map((check) => check.name);
      const other = async () => (await admin.execJson<ServiceEntry[]>('service-list')).find((service) => service.name === 'hello-other')?.status;
      // Away since the module was set up, which nothing else says
      assertEquals((await admin.exec('service start hello-other')).success, false);
      assertEquals([await other(), (await checks()).includes('service hello-other')], ['failed', true]);
      // Away for no longer than an update takes: the start waits for it
      const starting = admin.exec('service start hello-other');
      await new Promise((resolve) => setTimeout(resolve, 200));
      await Deno.rename(join(folder, '..', `away-${basename(folder)}`), join(folder, 'hello'));
      assertEquals((await starting).success, true);
      for (const until = Date.now() + PATIENCE_MS; await other() !== 'stopped' && Date.now() < until;) await new Promise((resolve) => setTimeout(resolve, 50));
      assertEquals(await other(), 'stopped');
      await Deno.rename(join(folder, 'hello'), join(folder, '..', `away-${basename(folder)}`));

      const setup = await admin.exec('mod setup --all');
      assertEquals(setup.success, false);
      assertEquals(await registered(), before);
      const entry = (await admin.execJson<ModuleEntry[]>('mod-list')).find((module) => module.name === 'hello');
      assertEquals([entry?.away, entry?.setup?.ok, entry?.groups], [true, false, ['readers']]);
      assertStringIncludes(entry?.setup?.problems[0] ?? '', 'there is no module in its folder /var/lib/modules/hello');
      assertStringIncludes(await admin.execString('JSON_OUTPUT=0 mod-list'), 'hello [folder missing]');
      const health = await admin.exec('health');
      assertEquals((health.data as { checks: HealthCheck[] }).checks.find((check) => check.name === 'module hello')?.state, 'fail');
      // The module's own check says it, and not one for each of its services
      assertEquals((await admin.exec('service start hello-other')).success, false);
      assertEquals([await other(), (await checks()).filter((name) => name.includes('hello'))], ['stopped', ['module hello']]);
      assertStringIncludes((await admin.exec('mod setup hello')).error ?? '', 'mod remove hello');
      assertEquals((await admin.execJson<{ groups: string[] }>('mod groups hello')).groups, ['readers']);
      assertStringIncludes((await admin.exec('mod groups hello --everyone')).error ?? '', 'there is no module in its folder');

      // An empty folder, as a disk's mount point is without the disk, holds no module either.
      await Deno.mkdir(join(folder, 'hello'));
      assertEquals((await admin.exec('mod setup --all')).success, false);
      assertEquals(await registered(), before);
      assertEquals((await admin.execJson<ModuleEntry[]>('mod-list')).find((module) => module.name === 'hello')?.away, true);
      await Deno.remove(join(folder, 'hello'));

      await Deno.rename(join(folder, '..', `away-${basename(folder)}`), join(folder, 'hello'));
      await admin.execString('mod setup --all');
      assertEquals(await registered(), before);
      const back = (await admin.execJson<ModuleEntry[]>('mod-list')).find((module) => module.name === 'hello');
      assertEquals([back?.away, back?.setup?.ok, back?.groups], [undefined, true, ['readers']]);
    });

    await t.step("mod list looks for a module's folder where modules are, not where its caller says", async () => {
      await admin.execString('user-create bo && user-passwd bo --new-password secret1');
      await admin.execString('mkdir /home/admin/shut && chmod 700 /home/admin/shut && echo x > /home/admin/shut/there');
      const bo = await testCtx.server.createShellClient({ username: 'bo', password: 'secret1' });
      try {
        await bo.execString('mkdir ~/m && ln -s /home/admin/shut/there ~/m/there && ln -s /home/admin/shut/absent ~/m/absent');
        assertEquals(await bo.execJson<ModuleEntry[]>('MOD_PATH=~/m MOD_INSTALL_PATH=/home/admin/shut mod-list'), []);
      } finally {
        bo.close();
      }
    });

    await t.step('mod install of one whose folder is away sets up again what depends on it, with its services, and keeps its groups', async () => {
      await Deno.mkdir(join(folder, 'needy', 'services', 'needy-svc'), { recursive: true });
      await Deno.writeTextFile(join(folder, 'needy', 'services', 'needy-svc', 'start.sh'), '$MOD_PATH/fetched/bin/fetched || exit 1\nsleep 1000\n');
      await Deno.writeTextFile(join(folder, 'needy', 'mod.json'), JSON.stringify({ name: 'needy', version: '1.0.0', dependencies: { fetched: '^1.0.0' } }));
      await Deno.mkdir(join(folder, 'needier'));
      await Deno.writeTextFile(
        join(folder, 'needier', 'mod.json'),
        JSON.stringify({ name: 'needier', version: '1.0.0', dependencies: { fetched: '^1.0.0', nowhere: '^1.0.0' } }),
      );
      await admin.execString('ln -s $MOD_INSTALL_PATH/needy $MOD_PATH/needy && ln -s $MOD_INSTALL_PATH/needier $MOD_PATH/needier && mod groups fetched readers');
      await Deno.remove(join(folder, 'fetched'), { recursive: true });
      assertEquals((await admin.exec('mod setup needy')).success, false);
      const lacking = await admin.exec('mod setup --all');
      assertStringIncludes(lacking.error ?? '', "needy: requires module 'fetched' (^1.0.0), and there is no module in its folder /var/lib/modules/fetched");
      const service = async () => (await admin.execJson<ServiceEntry[]>('service-list')).find((each) => each.name === 'needy-svc')?.status;
      const states = async () => (await admin.execJson<ModuleEntry[]>('mod-list')).map((module) => [module.name, module.setup?.ok, module.groups]).sort();
      assertEquals(await states(), [['fetched', false, ['readers']], ['hello', true, ['readers']], ['needier', false, undefined], ['needy', false, undefined]]);
      await admin.execString('service add needy-svc $MOD_PATH/needy/services/needy-svc && service enable needy-svc && service start needy-svc');
      for (const until = Date.now() + PATIENCE_MS; await service() !== 'failed' && Date.now() < until;) await new Promise((resolve) => setTimeout(resolve, 50));
      assertEquals(await service(), 'failed');
      await admin.execString('mod install fetched');
      assertEquals(await service(), 'running');
      assertEquals(await states(), [['fetched', true, ['readers']], ['hello', true, ['readers']], ['needier', false, undefined], ['needy', true, undefined]]);
      await admin.execString('mod remove --force needy && mod remove --force needier && mod groups fetched --everyone');
    });

    await t.step('mod remove drops one whose folder is away, with everything it had registered', async () => {
      await Deno.remove(join(folder, 'hello'), { recursive: true });
      assertStringIncludes(await admin.execString('JSON_OUTPUT=0 mod-remove --force hello'), 'There was no module in /var/lib/modules/hello to delete');
      const there = async (path: string) => (await admin.exec(`props -L ${path}`)).success;
      for (
        const path of [
          '/usr/modules/hello',
          '/etc/modules/hello.groups',
          '/etc/bashrc.d/readers',
          '/etc/thing.d/hello',
          '/groups/readers/.ui/nav.d/hello.json',
          '/var/pipelines/definitions/hello-flow',
          '/etc/services/available/hello-svc',
          '/etc/services/enabled/hello-other',
        ]
      ) assertEquals(await there(path), false, path);
      assertEquals((await admin.execJson<ModuleEntry[]>('mod-list')).some((module) => module.name === 'hello'), false);
      assertEquals((await admin.exec('mod setup --all')).success, true);
    });
  } finally {
    admin.close();
    await testCtx.teardown();
    await forge.stop();
    await Deno.remove(folder, { recursive: true });
  }
});
