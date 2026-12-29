/**
 * mod install and mod search against a forge that answers as Forgejo does: git's ref
 * advertisement, `/archive/<commit>.tar.gz` and the organisation's repositories in its API.
 *
 * What is pinned down: a module named by its name comes from the first source that has it, with
 * its dependencies; it is unpacked into the installed modules and linked into /usr/modules; the
 * same commit is not fetched again and a new one replaces the module whole; without a ref the newest
 * release is taken, a dependency at the newest in its range, and mod search lists it; a newest
 * release for another core's module API gives way to the newest for this one's; a ref — a tag, or a
 * commit's id whole or cut short — pins the commit; an update a dependent does not accept is
 * refused unless forced; --missing and --no-setup, as boot runs it, leave an installed module
 * alone and set nothing up, and replace one this core cannot run, and its dependency, with the
 * newest releases it can; an update of a module's pages alone leaves its services running; a module the deployment provides, one for another core and a
 * repository that holds no module leave nothing behind; a private repository is read with its
 * host's token; an install goes on when the session that asked for it ends, another is refused
 * while it runs, the same one is joined, and mod status says how it stands; and mod remove takes an
 * installed module's tree with it; mod outdated says what updating a module would take it to, and
 * which others go with it; modules named together are one change, judged where it ends; and mod
 * changelog lists a module's commits from what an update brings down past the one installed.
 */

import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import type {
  HealthAnswer,
  ModuleChangelog,
  ModuleEntry,
  ModuleGroups,
  ModuleInstallResult,
  ModuleInstallStatus,
  ModuleOutdated,
  ModuleSearch,
  SystemInfo,
} from '../../../../lib/api/mod.ts';
import { MODULE_API_VERSION } from '../../../../modules/mod.ts';
import { CORE_API_FILE } from '../mod/core-outdated.ts';
import { FakeForge, type Files, moduleFiles } from '../../../../testing/fake-forge.ts';
import { createTestContext, type ShellClient } from '../../../../testing/mod.ts';

const forge = new FakeForge();
const testCtx = createTestContext();
let client: ShellClient;

const install = async (args: string): Promise<{ success: boolean; answer?: ModuleInstallResult; error?: string }> => {
  const result = await client.exec(`mod install ${args}`);
  return { success: result.success, answer: result.data as ModuleInstallResult | undefined, error: result.error };
};

const run = async (command: string): Promise<string> => (await client.execString(`JSON_OUTPUT=0 ${command}`)).trim();

/** What else is beside the installed modules: a staging or a replaced tree left behind. */
const hidden = async (path: string): Promise<string[]> => (await client.execJson<string[]>(`ls -A ${path}`)).filter((name) => name.startsWith('.'));

Deno.test({ name: 'mod-install', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  forge.start();
  await testCtx.setup();
  client = await testCtx.server.createShellClient();
  try {
    await forge.publish('acme', 'module-base', moduleFiles('base', '1.0.0', 'base 1', { description: 'What the others stand on' }), { description: 'A module: base' });
    const first = await forge.publish('acme', 'module-greet', {
      ...moduleFiles('greet', '1.0.0', 'greet 1', { dependencies: { base: '^1.0.0' } }),
      'bin/greet-ts': {
        text:
          "#!ts\nimport type { CmdReturn, Command } from '@ein/client';\nconst greetTs = async (cmd: Command): CmdReturn => {\n  await cmd.write('greet from ts\\n');\n  return 0;\n};\ngreetTs.spec = { name: 'greet-ts', description: 'says so' };\nexport default greetTs;\n",
        mode: 0o755,
      },
    }, { tag: 'v1', description: 'Greets' });
    await client.execString(`config set CFG_MODULE_SOURCES '${forge.url('nobody')} ${forge.url('acme')}'`);

    await t.step('a module named by its name comes from the first source that has it, its dependency first', async () => {
      const { success, answer, error } = await install('greet');
      assert(success, error);
      assertEquals(answer?.installed.map((module) => [module.name, module.version, module.updated]), [['base', '1.0.0', false], ['greet', '1.0.0', false]]);
      assertEquals(answer?.installed[1].commit, first);
      assertEquals(answer?.installed[1].repository, `${forge.url('acme')}/module-greet`);

      assertEquals(await client.execJson<string[]>('ls $MOD_INSTALL_PATH'), ['base', 'greet']);
      const link = await client.execJson<{ softlink?: string }>('props -L $MOD_PATH/greet');
      assertEquals(link.softlink, '/var/lib/modules/greet');
      assertEquals(await run('$MOD_PATH/greet/bin/greet'), 'greet 1');
      assertEquals(await run('$MOD_PATH/greet/bin/greet-ts'), 'greet from ts');
      assertEquals(await run('$MOD_PATH/base/bin/base'), 'base 1');

      const listed = (await client.execJson<ModuleEntry[]>('mod-list')).find((module) => module.name === 'greet');
      assertEquals(listed?.installed?.commit, first);
      assertEquals(listed?.installed?.ref, 'main');
      assertEquals(listed?.setup?.ok, true);
      const info = await client.execJson<SystemInfo>('system-info');
      if (info.build) assertEquals(info.build.modules?.greet, first.slice(0, 9));
    });

    await t.step('the same commit is left alone; a new one replaces the module whole', async () => {
      const again = await install('greet');
      assert(again.success, again.error);
      assertEquals(again.answer?.installed, []);

      const second = await forge.publish('acme', 'module-greet', moduleFiles('greet', '1.1.0', 'greet 2', { dependencies: { base: '^1.0.0' } }));
      const update = await install('greet');
      assert(update.success, update.error);
      assertEquals(update.answer?.installed.map((module) => [module.name, module.commit, module.updated]), [['greet', second, true]]);
      assertEquals(await run('$MOD_PATH/greet/bin/greet'), 'greet 2');
      // The new tree replaced the old one rather than being laid over it.
      assertEquals(await client.execJson<string[]>('ls $MOD_INSTALL_PATH/greet/bin'), ['greet']);
      assertEquals(await hidden('$MOD_INSTALL_PATH'), []);
    });

    await t.step('a ref pins the commit, and the record says which', async () => {
      const pinned = await install(`${forge.url('acme')}/module-greet@v1`);
      assert(pinned.success, pinned.error);
      assertEquals(pinned.answer?.installed[0]?.commit, first);
      assertEquals(await run('$MOD_PATH/greet/bin/greet'), 'greet 1');
      assertEquals((await client.execJson<ModuleEntry[]>('mod-list')).find((module) => module.name === 'greet')?.installed?.ref, 'v1');
      assert((await install('greet@main')).success);

      const missing = await install('greet@v9');
      assertEquals(missing.success, false);
      assertStringIncludes(missing.error ?? '', "no branch, tag or commit 'v9'");

      // A commit's id cut short is the commit, recorded whole, and installing it again stays there.
      const byShortId = await install(`greet@${first.slice(0, 7)}`);
      assert(byShortId.success, byShortId.error);
      assertEquals([byShortId.answer?.installed[0]?.commit, byShortId.answer?.installed[0]?.ref], [first, first]);
      assertEquals(await run('$MOD_PATH/greet/bin/greet'), 'greet 1');
      const again = await install(`${forge.url('acme')}/module-greet@${first}`);
      assert(again.success, again.error);
      assertEquals(again.answer?.installed, []);
      const unknown = await install('greet@0000000');
      assertEquals(unknown.success, false);
      assertStringIncludes(unknown.error ?? '', "no branch, tag or commit '0000000'");
      assert((await install('greet@main')).success);
    });

    await t.step('an update a dependent does not accept is refused, unless forced', async () => {
      await forge.publish('acme', 'module-fan', moduleFiles('fan', '1.0.0', 'fan', { dependencies: { greet: '^1.0.0' } }));
      assert((await install(`${forge.url('acme')}/module-fan.git`)).success);

      await forge.publish('acme', 'module-greet', moduleFiles('greet', '2.0.0', 'greet 3', { dependencies: { base: '^1.0.0' } }));
      const refused = await install('greet');
      assertEquals(refused.success, false);
      assertStringIncludes(refused.error ?? '', 'fan needs greet ^1.0.0');
      assertEquals(await run('$MOD_PATH/greet/bin/greet'), 'greet 2');

      // Forced, the update is made, and the dependent set up again says it does not accept it.
      const forced = await install('greet --force');
      assertEquals(forced.success, false);
      assertStringIncludes(forced.error ?? '', 'fan: its setup failed after the install');
      assertEquals(await run('$MOD_PATH/greet/bin/greet'), 'greet 3');
      const fan = (await client.execJson<ModuleEntry[]>('mod-list')).find((module) => module.name === 'fan');
      assertEquals(fan?.setup?.ok, false);
    });

    await t.step('--missing leaves an installed module as it is, and --no-setup puts one in place without setting it up', async () => {
      await forge.publish('acme', 'module-greet', moduleFiles('greet', '2.1.0', 'greet 4', { dependencies: { base: '^1.0.0' } }));
      const kept = await install('--missing greet');
      assert(kept.success, kept.error);
      assertEquals(kept.answer?.installed, []);
      assertEquals(await run('$MOD_PATH/greet/bin/greet'), 'greet 3');

      await forge.publish('acme', 'module-quiet', moduleFiles('quiet', '1.0.0', 'quiet'));
      const placed = await install('--missing --no-setup quiet');
      assert(placed.success, placed.error);
      assertEquals(placed.answer?.installed.map((module) => module.name), ['quiet']);
      assertEquals((await client.execJson<ModuleEntry[]>('mod-list')).find((module) => module.name === 'quiet')?.setup, undefined);
      await client.execString('mod-remove --force quiet');
    });

    await t.step('--groups keeps the module named to its groups, not the dependency it brings; a group that is not there is refused', async () => {
      await client.execString('group-create crew --gid 7300');
      // Not a module source, so mod search below does not list them.
      await forge.publish('harbour', 'module-deck', moduleFiles('deck', '1.0.0', 'deck'));
      await forge.publish('harbour', 'module-helm', moduleFiles('helm', '1.0.0', 'helm', { dependencies: { deck: '^1.0.0' } }));
      const helm = `${forge.url('harbour')}/module-helm`;
      const refused = await install(`--groups nobody ${helm}`);
      assertEquals(refused.success, false);
      assertEquals((await client.execJson<string[]>('ls $MOD_INSTALL_PATH')).includes('helm'), false);

      const kept = await install(`--groups crew ${helm}`);
      assert(kept.success, kept.error);
      assertEquals(kept.answer?.installed.map((module) => module.name), ['deck', 'helm']);
      assertEquals((await client.execJson<ModuleGroups>('mod-groups helm')).groups, ['crew']);
      assertEquals((await client.execJson<ModuleGroups>('mod-groups deck')).groups, []);
      await client.execString('mod-remove --force helm && mod-remove --force deck');
    });

    await t.step("the deployment's module, one for another core, and a repository with no module leave nothing behind", async () => {
      await client.execString(`mkdir -p $DEV_MODULES_PATH/kept && echo '{"name":"kept","version":"1.0.0"}' > $DEV_MODULES_PATH/kept/mod.json`);
      await forge.publish('acme', 'module-kept', moduleFiles('kept', '2.0.0', 'kept'));
      await forge.publish('acme', 'module-future', {
        ...moduleFiles('future', '1.0.0', 'future'),
        'mod.json': JSON.stringify({ name: 'future', version: '1.0.0', coreApi: '^99.0.0' }),
      });
      await forge.publish('acme', 'module-empty', { 'README.md': 'nothing' });

      for (const [name, says] of [['kept', "one of the deployment's modules"], ['future', 'needs @ein/client ^99.0.0'], ['empty', 'no mod.json']]) {
        const refused = await install(name);
        assertEquals(refused.success, false, name);
        assertStringIncludes(refused.error ?? '', says);
      }
      assertEquals(await client.execJson<string[]>('ls $MOD_INSTALL_PATH'), ['base', 'fan', 'greet']);
      assertEquals(await hidden('$MOD_INSTALL_PATH'), []);
      // The deployment's name is refused before anything is fetched.
      assertEquals(forge.archives.filter((archive) => archive.startsWith('acme/module-kept@')), []);
    });

    await t.step("a private repository is read with its host's token", async () => {
      await forge.publish('acme', 'module-secret', moduleFiles('secret', '1.0.0', 'secret'), { token: 'let-me-in' });
      const refused = await install('secret');
      assertEquals(refused.success, false);
      assertStringIncludes(refused.error ?? '', 'CFG_MODULE_SOURCES_KEY');

      await client.execString(`config set CFG_MODULE_SOURCES_KEY 'http://${forge.host}=let-me-in'`);
      const allowed = await install('secret');
      assert(allowed.success, allowed.error);
      assertEquals(await run('$MOD_PATH/secret/bin/secret'), 'secret');
    });

    await t.step('mod search lists the published modules with what their default branch holds', async () => {
      const search = await client.execJson<ModuleSearch>('mod search');
      assertEquals(search.modules.map((module) => module.name), ['base', 'empty', 'fan', 'future', 'greet', 'kept', 'quiet', 'secret']);
      const greet = search.modules.find((module) => module.name === 'greet');
      assertEquals([greet?.version, greet?.compatible, greet?.description, greet?.commit], [
        '2.1.0',
        true,
        'Greets',
        forge.repositories.get('acme/module-greet')!.branches.get('main'),
      ]);
      // The module's own description wins over its repository's, which greet's mod.json lacks.
      assertEquals(search.modules.find((module) => module.name === 'base')?.description, 'What the others stand on');
      assertEquals(search.modules.find((module) => module.name === 'future')?.compatible, false);
      // The source with nothing in it is named, and the other still answers.
      assertEquals(search.failed.map((failure) => failure.source), [forge.url('nobody')]);

      assertEquals((await client.execJson<ModuleSearch>('mod search gree')).modules.map((module) => module.name), ['greet']);
      // greet is installed at 2.0.0's commit, and 2.1.0's is published; base is as published.
      const installed = (await client.execJson<ModuleEntry[]>('mod-list')).find((module) => module.name === 'greet')!.installed!.commit;
      assertStringIncludes(
        (await client.exec('JSON_OUTPUT=0 mod search greet')).data as string,
        `greet 2.1.0 [installed ${installed.slice(0, 9)}, ${greet!.commit!.slice(0, 9)} published]`,
      );
      assertStringIncludes((await client.exec('JSON_OUTPUT=0 mod search base')).data as string, 'base 1.0.0 [installed]');

      // With no source answering, the failure names each one and why.
      await client.execString(`config set CFG_MODULE_SOURCES '${forge.url('nobody')}'`);
      const unanswered = await client.exec('mod search');
      assertEquals(unanswered.success, false);
      assertStringIncludes(unanswered.error ?? '', `mod search: ${forge.url('nobody')}: `);
      await client.execString(`config set CFG_MODULE_SOURCES '${forge.url('nobody')} ${forge.url('acme')}'`);
    });

    await t.step("a member's environment does not choose what the administrator's tokens read", async () => {
      const commit = await forge.publish('closed', 'module-plans', moduleFiles('plans', '1.0.0', 'plans'), { token: 'let-me-in', message: 'feat: a closed plan' });
      const mods = '/tmp/eve/mods';
      const record = JSON.stringify({ repository: `${forge.url('closed')}/module-plans`, ref: 'main', commit });
      await client.execString('user-create eve && user-passwd eve --new-password hunter2');
      const eve = await testCtx.server.createShellClient({ username: 'eve', password: 'hunter2' });
      try {
        await eve.execString(
          `mkdir -p ${mods}/plans /tmp/eve/etc && echo '{"name":"plans","version":"1.0.0"}' > ${mods}/plans/mod.json && echo '${record}' > ${mods}/plans/.install.json && echo "export CFG_MODULE_SOURCES='${
            forge.url('closed')
          }'" > /tmp/eve/etc/config`,
        );
        const system = (await client.execJson<ModuleSearch>('mod search')).modules.map((module) => module.name);
        assertEquals((await eve.execJson<ModuleSearch>('ETC_PATH=/tmp/eve/etc mod-search')).modules.map((module) => module.name), system);

        for (const line of [`MOD_PATH=${mods} mod-changelog plans`, 'mod-changelog ../../tmp/eve/mods/plans']) {
          const refused = await eve.exec(line);
          assertEquals(refused.success, false, line);
          assertStringIncludes(refused.error ?? '', 'is installed');
        }
        const outdated = await eve.execJson<ModuleOutdated>(`MOD_PATH=${mods} mod-outdated`);
        assertEquals([...outdated.modules, ...outdated.failed].filter((module) => module.name === 'plans'), []);
      } finally {
        eve.close();
      }
    });

    await t.step('without a ref the newest release is installed, a dependency at the newest in its range, and mod search lists it', async () => {
      await forge.publish('acme', 'module-tide', moduleFiles('tide', '0.1.0', 'tide 0.1.0'), { tag: 'v0.1.0' });
      const lowTide = await forge.publish('acme', 'module-tide', moduleFiles('tide', '0.1.1', 'tide 0.1.1'), { tag: 'v0.1.1' });
      const highTide = await forge.publish('acme', 'module-tide', moduleFiles('tide', '0.2.0', 'tide 0.2.0'), { tag: 'v0.2.0' });
      const unreleased = await forge.publish('acme', 'module-tide', moduleFiles('tide', '0.2.0', 'tide unreleased'));
      await forge.publish('acme', 'module-anchor', moduleFiles('anchor', '1.0.0', 'anchor', { dependencies: { tide: '^0.1.0' } }));

      const anchored = await install('anchor');
      assert(anchored.success, anchored.error);
      assertEquals(anchored.answer?.installed.map((module) => [module.name, module.ref, module.commit]), [
        ['tide', 'v0.1.1', lowTide],
        ['anchor', 'main', forge.repositories.get('acme/module-anchor')!.branches.get('main')],
      ]);

      const search = await client.execJson<ModuleSearch>('mod search tide');
      assertEquals(search.modules.map((module) => [module.release, module.version, module.commit]), [['v0.2.0', '0.2.0', highTide]]);
      assertStringIncludes(await run('mod search tide'), `tide 0.2.0 [installed ${lowTide.slice(0, 9)}, v0.2.0 published]`);

      await client.execString('mod-remove --force anchor');
      const updated = await install('tide');
      assert(updated.success, updated.error);
      assertEquals(updated.answer?.installed.map((module) => [module.ref, module.commit]), [['v0.2.0', highTide]]);
      assertEquals(await run('$MOD_PATH/tide/bin/tide'), 'tide 0.2.0');

      // The default branch past the newest release is not behind it.
      assert((await install('tide@main')).success);
      assertEquals(await run('$MOD_PATH/tide/bin/tide'), 'tide unreleased');
      assertEquals((await client.execJson<ModuleEntry[]>('mod-list')).find((module) => module.name === 'tide')?.installed?.commit, unreleased);
      assertStringIncludes(await run('mod search tide'), 'tide 0.2.0 [installed]');
      await client.execString('mod-remove --force tide');
    });

    await t.step('without a ref a newest release for another core gives way to the newest for this one, and mod search says so', async () => {
      await forge.publish('acme', 'module-reef', moduleFiles('reef', '0.1.0', 'reef 0.1.0'), { tag: 'v0.1.0' });
      const runnable = await forge.publish('acme', 'module-reef', moduleFiles('reef', '0.1.1', 'reef 0.1.1'), { tag: 'v0.1.1' });
      await forge.publish('acme', 'module-reef', moduleFiles('reef', '0.2.0', 'reef 0.2.0', { coreApi: '^99.0.0' }), { tag: 'v0.2.0' });
      await forge.publish('acme', 'module-lagoon', moduleFiles('lagoon', '1.0.0', 'lagoon', { dependencies: { reef: '>=0.1.0' } }));

      const search = await client.execJson<ModuleSearch>('mod search reef');
      assertEquals(search.modules.map((module) => [module.release, module.version, module.commit, module.compatible, module.newest]), [
        ['v0.1.1', '0.1.1', runnable, true, { release: 'v0.2.0', version: '0.2.0', coreApi: '^99.0.0', core: 'too-old' }],
      ]);
      assertStringIncludes(await run('mod search reef'), 'reef 0.1.1 (0.2.0 needs core API ^99.0.0, this is ');

      const refused = await install('reef@v0.2.0');
      assertEquals(refused.success, false);
      assertStringIncludes(refused.error ?? '', 'needs @ein/client ^99.0.0');

      // As a dependency too, the newest in its range this core can run.
      const lagoon = await install('lagoon');
      assert(lagoon.success, lagoon.error);
      assertEquals(lagoon.answer?.installed.map((module) => [module.name, module.ref]), [['reef', 'v0.1.1'], ['lagoon', 'main']]);
      await client.execString('mod-remove --force lagoon && mod-remove --force reef');

      assertStringIncludes(await run('mod install reef'), 'reef 0.2.0 needs core API ^99.0.0, and this core provides ');
      assertEquals((await client.execJson<ModuleEntry[]>('mod-list')).find((module) => module.name === 'reef')?.installed?.commit, runnable);
      assertEquals(await run('$MOD_PATH/reef/bin/reef'), 'reef 0.1.1');
      await client.execString('mod-remove --force reef');
    });

    await t.step('--missing replaces an installed module this core cannot run with the newest release it can, its dependency too', async () => {
      const placed = await install('lagoon');
      assert(placed.success, placed.error);
      // As after an update of core that changed the module API: both ask for one it does not provide,
      // and lagoon for a reef older than any this core runs.
      await client.execString(`echo '{"name":"reef","version":"0.1.1","coreApi":"^99.0.0"}' > $MOD_INSTALL_PATH/reef/mod.json`);
      await client.execString(
        `echo '{"name":"lagoon","version":"0.9.0","coreApi":"^99.0.0","dependencies":{"reef":"<0.1.0"}}' > $MOD_INSTALL_PATH/lagoon/mod.json`,
      );

      const said = await run(`mod install --missing --no-setup ${forge.url('acme')}/module-lagoon ${forge.url('acme')}/module-reef`);
      assertStringIncludes(said, 'lagoon 0.9.0 is installed and needs core API ^99.0.0, and this core provides ');
      assertStringIncludes(said, 'reef 0.1.1 is installed and needs core API ^99.0.0');
      assertStringIncludes(said, 'reef is installed; left as it is');
      const modules = await client.execJson<ModuleEntry[]>('mod-list');
      const placedNow = modules.filter((module) => ['reef', 'lagoon'].includes(module.name)).map((module) => [module.name, module.version, module.installed?.ref]);
      assertEquals(placedNow.sort(), [
        ['lagoon', '1.0.0', 'main'],
        ['reef', '0.1.1', 'v0.1.1'],
      ]);
      assertEquals(await run('$MOD_PATH/reef/bin/reef'), 'reef 0.1.1');
      await client.execString('mod-remove --force lagoon && mod-remove --force reef');
    });

    await t.step('an install goes on without the session that asked for it, one at a time, and mod status says how it stands', async () => {
      await forge.publish('acme', 'module-slow', moduleFiles('slow', '1.0.0', 'slow'));
      await client.exec('user-create mona && user-passwd mona --new-password secret1');
      const member = await testCtx.server.createShellClient({ username: 'mona', password: 'secret1' });
      // Left by an install EiN stopped in the middle of: the next one clears it away.
      await client.execString('mkdir $MOD_INSTALL_PATH/.staging-left');
      const archive = Promise.withResolvers<void>();
      forge.hold = archive.promise;

      const asker = await testCtx.server.createShellClient();
      const asked = asker.exec('mod install slow').catch(() => undefined);
      let status: ModuleInstallStatus;
      do {
        status = await client.execJson<ModuleInstallStatus>('mod status');
      } while (status.install?.args.join(' ') !== 'slow' || status.install.state !== 'running');
      asker.close();
      await asked;
      // A member is told that it runs, not what it was asked, who asked or what it says.
      const seen = await member.execJson<ModuleInstallStatus>('mod status');
      assertEquals([seen.install?.id, seen.install?.state, seen.install?.args, seen.install?.by, seen.install?.lines], [
        status.install.id,
        'running',
        [],
        '',
        [],
      ]);

      const other = await install('greet');
      assertEquals(other.success, false);
      assertStringIncludes(other.error ?? '', 'mod install slow is running');
      const joined = await client.execJson<ModuleInstallStatus>('mod install --background slow');
      assertEquals(joined.install?.id, status.install.id);

      archive.resolve();
      forge.hold = undefined;
      const followed = await client.execJson<ModuleInstallStatus>('mod status --follow');
      assertEquals(followed.install?.state, 'done');
      assertEquals(followed.install?.result?.installed.map((module) => module.name), ['slow']);
      assertEquals(await run('$MOD_PATH/slow/bin/slow'), 'slow');
      assertEquals(await hidden('$MOD_INSTALL_PATH'), []);
      assertStringIncludes(await run('mod status'), 'mod install slow: done');
      const outline = (await member.execJson<ModuleInstallStatus>('mod status')).install;
      assertEquals([outline?.result, outline?.installed], [undefined, [{ name: 'slow', version: '1.0.0', updated: false }]]);
      const told = (await member.execString('JSON_OUTPUT=0 mod status')).trim();
      assertStringIncludes(told, 'A module install: done');
      assertStringIncludes(told, 'Installed slow 1.0.0');
      assertEquals(told.includes('acme') || told.includes('admin'), false);
      member.close();
      await client.execString('mod-remove --force slow && user-delete mona');
    });

    await t.step("an update of a module's pages alone leaves its services running, and one of its commands does not", async () => {
      const beacon = (version: string, says: string, page: string): Files => ({
        ...moduleFiles('beacon', version, says),
        'services/beacon/start.sh': { text: 'sleep 3600\n', mode: 0o755 },
        'ui/pages/beacon.tsx': `export default () => '${page}';\n`,
      });
      await forge.publish('acme', 'module-beacon', beacon('1.0.0', 'beacon 1', 'first'));
      assert((await install('beacon')).success);

      await forge.publish('acme', 'module-beacon', beacon('1.0.1', 'beacon 1', 'second'));
      assertStringIncludes(await run('mod install beacon'), 'Nothing but the pages of beacon changed: its services keep running');

      await forge.publish('acme', 'module-beacon', beacon('1.0.2', 'beacon 2', 'second'));
      assertEquals((await run('mod install beacon')).includes('Nothing but the pages'), false);

      // One that had stopped working, its folder away for a while, starts its services even when no file changed.
      await run('mv --no-relink $MOD_INSTALL_PATH/beacon $MOD_INSTALL_PATH/.beacon');
      assertEquals((await client.exec('mod setup beacon')).success, false);
      await run('mv --no-relink $MOD_INSTALL_PATH/.beacon $MOD_INSTALL_PATH/beacon');
      assertEquals((await run('mod install --force beacon')).includes('Nothing but the pages'), false);
      assertEquals(await run('$MOD_PATH/beacon/bin/beacon'), 'beacon 2');
      await client.execString('mod-remove --force beacon');
    });

    await t.step('mod outdated says what updating each takes: the newest release this core runs, or its branch now', async () => {
      const outdated = async (names: string) => (await client.execJson<ModuleOutdated>(`mod outdated ${names}`)).modules;
      const old = await forge.publish('acme', 'module-swell', moduleFiles('swell', '0.1.0', 'swell 0.1.0'), { tag: 'v0.1.0' });
      assert((await install('swell')).success);
      const repository = `${forge.url('acme')}/module-swell`;
      assertEquals(await outdated('swell'), [
        { name: 'swell', version: '0.1.0', ref: 'v0.1.0', commit: old, target: repository, latest: { ref: 'v0.1.0', commit: old, version: '0.1.0' }, behind: false },
      ]);
      assertEquals(await run('mod outdated swell'), 'swell is up to date');

      const next = await forge.publish('acme', 'module-swell', moduleFiles('swell', '0.2.0', 'swell 0.2.0'), { tag: 'v0.2.0' });
      // A newer release for another core is passed over for the newest this one runs.
      await forge.publish('acme', 'module-swell', moduleFiles('swell', '0.3.0', 'swell 0.3.0', { coreApi: '^99.0.0' }), { tag: 'v0.3.0' });
      const [behind] = await outdated('swell');
      assertEquals([behind.target, behind.latest, behind.behind], [repository, { ref: 'v0.2.0', commit: next, version: '0.2.0' }, true]);
      assertEquals(
        await run('mod outdated swell'),
        `swell 0.1.0 → 0.2.0 (v0.2.0)\nswell 0.3.0 cannot be installed: it needs core API ^99.0.0, and this core provides ${MODULE_API_VERSION}: EiN is too old for it`,
      );

      // From its branch, a new commit on it is behind, the same version or not; a commit pinned is left out.
      await forge.publish('acme', 'module-swell', moduleFiles('swell', '0.3.1', 'swell main'));
      assert((await install('swell@main')).success);
      assertEquals((await outdated('swell'))[0].behind, false);
      const tip = await forge.publish('acme', 'module-swell', moduleFiles('swell', '0.3.1', 'swell tip'));
      const [branch] = await outdated('swell');
      assertEquals([branch.target, branch.latest.commit, branch.behind], [`${repository}@main`, tip, true]);
      assert((await install(`swell@${old}`)).success);
      assertEquals(await outdated('swell'), []);
      await client.execString('mod-remove --force swell');
    });

    await t.step('mod outdated says what this core cannot run, what is only a prerelease, and which modules a newer core leaves out', async () => {
      const outdated = async (args: string) => await client.execJson<ModuleOutdated>(`mod outdated ${args}`);
      const own = (await client.execJson<SystemInfo>('system-info')).version;
      const publishCore = (version: string, api: string) =>
        forge.publish('acme', 'core', { [CORE_API_FILE]: `/** The module API. */\nexport const MODULE_API_VERSION = '${api}';\n` }, { tag: `v${version}` });

      const old = await forge.publish('acme', 'module-ebb', moduleFiles('ebb', '0.1.0', 'ebb 1'), { tag: 'v0.1.0' });
      await forge.publish('acme', 'module-flow', moduleFiles('flow', '0.1.0', 'flow 1'), { tag: 'v0.1.0' });
      await forge.publish('acme', 'module-moon', moduleFiles('moon', '0.1.0', 'moon 1', { coreApi: `>=${MODULE_API_VERSION}` }), { tag: 'v0.1.0' });
      assert((await install('ebb flow moon')).success);

      // The core that runs is the newest: nothing is said of it.
      await publishCore(own!, MODULE_API_VERSION);
      assertEquals((await outdated('ebb')).core, { version: own!, api: MODULE_API_VERSION, leaves: [] });

      // A newer one, with a release of ebb for it, which this core passes over, and only a prerelease of flow.
      await publishCore('98.0.0', '99.0.0');
      await forge.publish('acme', 'module-ebb', moduleFiles('ebb', '0.2.0', 'ebb 2', { coreApi: '^99.0.0' }), { tag: 'v0.2.0' });
      await forge.publish('acme', 'module-flow', moduleFiles('flow', '0.2.0-dev.1', 'flow 2', { coreApi: '^99.0.0' }), { tag: 'v0.2.0-dev.1' });
      const { modules, core } = await outdated('ebb flow moon');
      const accepts = `^${MODULE_API_VERSION}`;
      assertEquals(core.latest, { ref: 'v98.0.0', version: '98.0.0', api: '99.0.0' });
      assertEquals(core.leaves.filter((each) => ['ebb', 'flow', 'moon'].includes(each.name)), [
        { name: 'ebb', version: '0.1.0', coreApi: accepts, core: 'too-new', fix: { ref: 'v0.2.0', version: '0.2.0' } },
        { name: 'flow', version: '0.1.0', coreApi: accepts, core: 'too-new', unreleased: { ref: 'v0.2.0-dev.1', version: '0.2.0-dev.1' } },
      ]);
      const [ebb, flow] = modules;
      assertEquals([ebb.behind, ebb.latest.commit, ebb.passed], [false, old, { ref: 'v0.2.0', version: '0.2.0', coreApi: '^99.0.0', core: 'too-old' }]);
      assertEquals([flow.behind, flow.unreleased], [false, { ref: 'v0.2.0-dev.1', version: '0.2.0-dev.1', coreApi: '^99.0.0', core: 'too-old' }]);
      const said = await run('mod outdated ebb flow moon');
      assertStringIncludes(said, `  ebb 0.1.0 needs core API ${accepts}: EiN installs 0.2.0 (v0.2.0), which runs on it, as it starts`);
      assertStringIncludes(said, `  flow 0.1.0 needs core API ${accepts} and will not work: 0.2.0-dev.1, which runs on it, is not released`);
      assertStringIncludes(
        said,
        `ebb 0.2.0 cannot be installed: it needs core API ^99.0.0, and this core provides ${MODULE_API_VERSION}: EiN is too old for it, and EiN 98.0.0 is not`,
      );
      assertStringIncludes(said, 'flow 0.2.0-dev.1 is a newer build, not released');
      assertEquals(said.includes('moon'), false);
      assertStringIncludes((await install('ebb@v0.2.0')).error ?? '', 'EiN is too old for it: update EiN first');

      // Another core than the newest, named by its version or a branch.
      assertEquals((await outdated(`--core ${own} ebb`)).core.leaves, []);
      assertEquals((await outdated('--core main ebb')).core.latest, { ref: 'main', api: '99.0.0' });
      // For an older core, an older release of the module does.
      await forge.publish('acme', 'module-ebb', moduleFiles('ebb', '0.0.9', 'ebb 0', { coreApi: '^0.1.0' }), { tag: 'v0.0.9' });
      await forge.publish('acme', 'core', { [CORE_API_FILE]: "export const MODULE_API_VERSION = '0.1.0';\n" }, { branch: 'old' });
      assertEquals((await outdated('--core old ebb')).core.leaves.find((each) => each.name === 'ebb')?.fix, { ref: 'v0.0.9', version: '0.0.9' });
      assertStringIncludes((await outdated('--core 97.0.0 ebb')).core.problem ?? '', "'97.0.0'");

      // A member names a release alone: of any other ref the answer is the same whether core has it or not.
      const commit = forge.repositories.get('acme/core')!.branches.get('old')!;
      await forge.publish('acme', 'core', { [CORE_API_FILE]: "export const MODULE_API_VERSION = '99.1.0';\n" }, { tag: 'v98.1.0-dev.1' });
      await client.execString('user-create fay && user-passwd fay --new-password hunter2');
      const fay = await testCtx.server.createShellClient({ username: 'fay', password: 'hunter2' });
      try {
        const asked = async (ref: string) => (await fay.execJson<ModuleOutdated>(`mod-outdated --core ${ref} ebb`)).core;
        for (const ref of ['98.0.0', 'v98.0.0']) assertEquals((await asked(ref)).latest, { ref: 'v98.0.0', version: '98.0.0', api: '99.0.0' });
        const absent = await asked('absent');
        assertStringIncludes(absent.problem ?? '', "no release 'absent', and only an administrator");
        for (const ref of ['old', 'main', 'HEAD', 'refs/heads/old', 'refs/tags/v98.0.0', '98.1.0-dev.1', commit, 'f'.repeat(40)]) {
          assertEquals(await asked(ref), { ...absent, problem: absent.problem!.replace('absent', ref) }, ref);
        }
      } finally {
        fay.close();
      }

      // One installed that asks for an older core's API does not work, with nothing newer to update to, and health says so.
      await client.execString(`echo '{"name":"ebb","version":"0.1.0","coreApi":"^0.1.0"}' > $MOD_INSTALL_PATH/ebb/mod.json`);
      assertEquals((await client.exec('mod setup ebb')).success, false);
      assertEquals((await outdated('ebb')).modules[0].unmet, { coreApi: '^0.1.0', core: 'too-new' });
      const health = await client.execJson<HealthAnswer>('health');
      assertEquals(health.verdict, 'needs-person');
      assertStringIncludes(health.checks.find((check) => check.name === 'module ebb')?.reason ?? '', 'EiN is too new for it, and a newer release of ebb is needed');

      await client.execString('mod-remove --force ebb && mod-remove --force flow && mod-remove --force moon');
      forge.repositories.delete('acme/core');
    });

    await t.step('modules named together are one change: a release that breaks its dependents goes in with theirs, and mod outdated says which go together', async () => {
      const outdated = async () => (await client.execJson<ModuleOutdated>('mod outdated keel mast sail')).modules;
      await forge.publish('acme', 'module-keel', moduleFiles('keel', '0.1.0', 'keel 1'), { tag: 'v0.1.0' });
      await forge.publish('acme', 'module-mast', moduleFiles('mast', '0.1.0', 'mast 1', { dependencies: { keel: '^0.1.0' } }), { tag: 'v0.1.0' });
      await forge.publish('acme', 'module-sail', moduleFiles('sail', '0.1.0', 'sail 1', { dependencies: { keel: '^0.1.0' } }), { tag: 'v0.1.0' });
      assert((await install('mast sail')).success);

      await forge.publish('acme', 'module-keel', moduleFiles('keel', '0.2.0', 'keel 2'), { tag: 'v0.2.0' });
      await forge.publish('acme', 'module-mast', moduleFiles('mast', '0.2.0', 'mast 2', { dependencies: { keel: '^0.2.0' } }), { tag: 'v0.2.0' });
      // Either alone is refused, saying what to name beside it.
      const provider = await install('keel');
      assertEquals(provider.success, false);
      assertStringIncludes(provider.error ?? '', 'mast needs keel ^0.1.0, sail needs keel ^0.1.0, and this is keel 0.2.0: mod install keel mast sail updates them together');
      const dependent = await install('mast');
      assertEquals(dependent.success, false);
      assertStringIncludes(dependent.error ?? '', 'mast needs keel ^0.2.0, and keel 0.1.0 is installed: mod install keel mast updates both');

      // sail has no release that takes keel 0.2.0 yet, so it holds keel and mast, and naming them is refused.
      const [keel, mast] = await outdated();
      assertEquals([keel.together, keel.held], [['mast'], ['sail 0.1.0 needs keel ^0.1.0, and nothing newer of sail takes keel 0.2.0']]);
      assertEquals([mast.together, mast.held], [['keel'], ['sail 0.1.0 needs keel ^0.1.0, and nothing newer of sail takes keel 0.2.0']]);
      assertStringIncludes(await run('mod outdated keel'), 'keel 0.1.0 → 0.2.0 (v0.2.0), with mast\n  held: sail 0.1.0 needs keel ^0.1.0');
      assertEquals((await install('keel mast')).success, false);
      assertEquals(await run('$MOD_PATH/keel/bin/keel'), 'keel 1');

      // To a member outside its groups, a module that holds an update or goes along with it is never named.
      await client.execString('user-create gil && user-passwd gil --new-password hunter2 && mod-groups sail crew');
      const gil = await testCtx.server.createShellClient({ username: 'gil', password: 'hunter2' });
      const toGil = async (args = '') => {
        const answer = await gil.execJson<ModuleOutdated>(`mod-outdated ${args}`);
        assertEquals(JSON.stringify(answer).includes('sail'), false);
        return answer.modules.filter((each) => ['keel', 'mast'].includes(each.name)).map((each) => [each.name, each.together, each.held]);
      };
      const unnamed = ['a module kept to groups you are not in holds it'];
      assertEquals(await toGil(), [['keel', ['mast'], unnamed], ['mast', ['keel'], unnamed]]);
      const asked = await gil.execJson<ModuleOutdated>('mod-outdated sail');
      assertEquals([asked.modules, asked.failed], [[], []]);

      // Once it has, the three go in as one, the dependent named first, keel put in place before what needs it.
      await forge.publish('acme', 'module-sail', moduleFiles('sail', '0.2.0', 'sail 2', { dependencies: { keel: '^0.2.0' } }), { tag: 'v0.2.0' });
      assertEquals((await outdated()).map((each) => [each.name, each.together, each.held]), [
        ['keel', ['mast', 'sail'], []],
        ['mast', ['keel', 'sail'], []],
        ['sail', ['keel', 'mast'], []],
      ]);
      assertEquals(await toGil(), [['keel', ['mast'], []], ['mast', ['keel'], []]]);
      // It is published for anyone to find, but only someone who may use it is told that it is installed.
      const found = async (shell: typeof client) => (await shell.execString('mod-search sail', { json: false })).split('\n').find((each) => each.startsWith('sail'));
      assertStringIncludes((await found(client)) ?? '', '[installed');
      assertEquals((await found(gil))?.includes('installed'), false);
      // Nor when its repository does not answer.
      const repository = forge.repositories.get('acme/module-sail')!;
      forge.repositories.delete('acme/module-sail');
      assertEquals(await toGil(), [['keel', ['mast'], unnamed], ['mast', ['keel'], unnamed]]);
      forge.repositories.set('acme/module-sail', repository);
      gil.close();
      await client.execString('mod-groups sail --everyone');
      const together = await install('mast keel sail');
      assert(together.success, together.error);
      assertEquals(together.answer?.installed.map((module) => [module.name, module.version]), [['keel', '0.2.0'], ['mast', '0.2.0'], ['sail', '0.2.0']]);
      assertEquals(
        (await client.execJson<ModuleEntry[]>('mod-list')).filter((module) => ['keel', 'mast', 'sail'].includes(module.name)).map((module) => module.setup?.ok),
        [true, true, true],
      );
    });

    await t.step('mod changelog lists the commits from what an update brings down past the one installed, with their release tags', async () => {
      const changelog = (args = '') => client.execJson<ModuleChangelog>(`mod changelog keel ${args}`);
      const installed = (await changelog()).installed.commit;
      const fix = await forge.publish('acme', 'module-keel', moduleFiles('keel', '0.2.1', 'keel 3'), { message: 'fix(keel): a knot holds\n\nIt held only once.' });
      const release = await forge.publish('acme', 'module-keel', moduleFiles('keel', '0.2.1', 'keel 3'), { tag: 'v0.2.1', message: 'chore(release): keel 0.2.1' });

      const answer = await changelog();
      assertEquals([answer.installed.version, answer.latest.version, answer.latest.commit], ['0.2.0', '0.2.1', release]);
      assertEquals(
        answer.commits.slice(0, 3).map((each) => [each.commit, each.subject, each.tags, each.installed, each.coming]),
        [[release, 'chore(release): keel 0.2.1', ['v0.2.1'], false, true], [fix, 'fix(keel): a knot holds', [], false, true], [
          installed,
          answer.commits[2].subject,
          ['v0.2.0'],
          true,
          false,
        ]],
      );
      assertEquals(answer.commits[1].body, 'It held only once.');
      assertEquals(answer.commits.at(-1)?.tags, ['v0.1.0']);
      assertEquals(answer.more, false);

      const limited = await changelog('--limit 2');
      assertEquals([limited.commits.length, limited.more], [2, true]);
      assertStringIncludes(await run('mod changelog keel --limit 2'), 'The installed commit');

      const refused = await client.exec('mod changelog nothing');
      assertEquals(refused.success, false);
      assertStringIncludes(refused.error ?? '', 'no module nothing is installed');
      await client.execString('mod-remove --force mast && mod-remove --force sail && mod-remove --force keel');
    });

    await t.step("mod remove takes an installed module's tree with it", async () => {
      await client.execString('mod-remove --force fan');
      assertEquals(await client.execJson<string[]>('ls $MOD_INSTALL_PATH'), ['base', 'greet', 'secret']);
      assertEquals((await client.execJson<ModuleEntry[]>('mod-list')).some((module) => module.name === 'fan'), false);
    });
  } finally {
    client?.close();
    await testCtx.teardown();
    await forge.stop();
  }
});
