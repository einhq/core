/**
 * A module kept to groups (`mod groups`): its PATH line moves from /etc/bashrc to
 * /etc/bashrc.d/<group>, for each of its groups and the administrators, and its navigation from
 * /etc/ui/nav.d to /groups/<group>/.ui/nav.d in each group's home, made if the group had none; a member's shell has its commands and navigation, and
 * anyone else's has neither and is refused its commands by path. Making it everyone's again, and
 * removing it, move them back and forget the groups.
 */

import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import type { UiNav } from '@ui/nav';
import type { GroupEntry, HealthAnswer, ModuleEntry, ModuleGroups } from '../../../../lib/api/mod.ts';
import { ADMIN_ACCESS } from '../../../../lib/access/mod.ts';
import { BASHRC_GROUPS_PATH, groupHomePath, HOME_UI_NAV_D, MOD_INSTALL_PATH, MODULE_GROUPS_PATH, UI_NAV_D_PATH } from '../../../../lib/paths.ts';
import { createTestContext, type ShellClient } from '../../../../testing/mod.ts';

const testCtx = createTestContext();

Deno.test({ name: 'mod groups', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const { vfs } = await testCtx.setup();
  const admin: ShellClient = await testCtx.server.createShellClient();
  const id = crypto.randomUUID().slice(0, 8);
  const name = `kept-${id}`;
  const bin = `/usr/modules/${name}/bin`;
  const nav = `{"sections":[{"id":"main"}],"sidebar":[{"id":"${name}.page","section":"main","label":"Kept","icon":"x","to":"/kept"}]}`;

  const read = async (path: string): Promise<string | undefined> => {
    const res = await admin.exec(`cat ${path}`);
    return res.success ? `${res.data}` : undefined;
  };
  const exists = async (path: string): Promise<boolean> => await vfs.exists(ADMIN_ACCESS, path, { follow: false });
  const navIds = (answer: UiNav) => answer.sections.flatMap((section) => section.items.map((item) => item.id));

  try {
    // The administrators' group and the groups' homes, as boot makes them; gids clear of the ones boot reserves.
    await admin.exec(`group-exists admin || group-create admin --gid 0`);
    await admin.exec('mkdir -p /groups');
    await admin.exec(`group-create sailors-${id} --gid 7200 && group-create gardeners-${id} --gid 7201`);
    await admin.exec(`user-create anna-${id} && user-passwd anna-${id} --new-password secret1 && group-add-member sailors-${id} anna-${id}`);
    await admin.exec(`user-create bert-${id} && user-passwd bert-${id} --new-password secret1 && group-add-member gardeners-${id} bert-${id}`);
    await admin.exec(
      `mkdir -p $MOD_PATH/${name}/ui $MOD_PATH/${name}/bin && echo '{"name":"${name}","version":"1.0.0"}' > $MOD_PATH/${name}/mod.json && echo '${nav}' > $MOD_PATH/${name}/ui/nav.json`,
    );
    await admin.exec(`echo 'echo ahoy' > $MOD_PATH/${name}/bin/hello-${id} && chmod 755 $MOD_PATH/${name}/bin/hello-${id}`);
    assertEquals((await admin.exec(`mod-setup ${name}`)).success, true);

    await t.step("everyone's: its PATH line in /etc/bashrc, its navigation in /etc/ui/nav.d", async () => {
      assertStringIncludes((await read('/etc/bashrc')) ?? '', bin);
      assert(await exists(`${UI_NAV_D_PATH}/${name}.json`));
      assertEquals(await admin.execJson<ModuleGroups>(`mod-groups ${name}`), { name, groups: [] });
    });

    await t.step('a group that is not there, or cannot have a home, is refused', async () => {
      assertEquals((await admin.exec(`mod-groups ${name} nobody-${id}`)).success, false);
      const own = await admin.exec(`mod-groups ${name} anna-${id}`);
      assertEquals(own.success, false);
      assertStringIncludes(`${own.error ?? ''}`, 'can have a home');
      assertEquals(await exists(`${MODULE_GROUPS_PATH}/${name}.groups`), false);
    });

    await t.step('kept to a group: its lines move to the group and the administrators, its navigation into the home the group is given', async () => {
      // A shell open since it was everyone's has it on its PATH, until its next command.
      const early = await testCtx.server.createShellClient({ username: `bert-${id}`, password: 'secret1' });
      try {
        assertStringIncludes(`${(await early.exec('echo $PATH')).data}`, bin);
        assertEquals((await admin.exec(`mod-groups ${name} sailors-${id}`)).success, true);
        assertEquals(`${(await early.exec('echo $PATH')).data}`.includes(bin), false);
      } finally {
        early.close();
      }
      assertEquals(`${await read(`${MODULE_GROUPS_PATH}/${name}.groups`)}`.trim(), `sailors-${id}`);
      assertEquals((await read('/etc/bashrc'))?.includes(bin), false);
      assertStringIncludes((await read(`${BASHRC_GROUPS_PATH}/sailors-${id}`)) ?? '', bin);
      assertStringIncludes((await read(`${BASHRC_GROUPS_PATH}/admin`)) ?? '', bin);
      assertEquals(await exists(`${UI_NAV_D_PATH}/${name}.json`), false);
      assert(await exists(`${groupHomePath(`sailors-${id}`)}/${HOME_UI_NAV_D}/${name}.json`));
    });

    await t.step('a group a module is kept to is a feature group in group-list', async () => {
      await admin.exec(`mod-groups ${name} sailors-${id}`);
      const groups = await admin.execJson<GroupEntry[]>('group-list');
      assertEquals(groups.find((group) => group.groupname === `sailors-${id}`)?.feature, true);
      assertEquals(groups.find((group) => group.groupname === `gardeners-${id}`)?.feature, undefined);
    });

    await t.step('a member has its commands, navigation and listing; someone else none of them, and its commands are refused', async () => {
      const anna = await testCtx.server.createShellClient({ username: `anna-${id}`, password: 'secret1' });
      const bert = await testCtx.server.createShellClient({ username: `bert-${id}`, password: 'secret1' });
      try {
        assertEquals(`${(await anna.exec(`hello-${id}`)).data}`.trim(), 'ahoy');
        assert(navIds(await anna.execJson<UiNav>('ui-nav')).includes(`${name}.page`));
        assert((await anna.execJson<ModuleEntry[]>('mod-list')).some((entry) => entry.name === name && entry.groups?.[0] === `sailors-${id}`));

        assertEquals(`${(await bert.exec('echo $PATH')).data}`.includes(bin), false);
        assertEquals((await bert.exec(`hello-${id}`)).success, false);
        const refused = await bert.exec(`${bin}/hello-${id}`);
        assertEquals(refused.success, false);
        assertStringIncludes(`${refused.error ?? ''}${refused.data ?? ''}`, 'kept to groups');
        assertEquals(navIds(await bert.execJson<UiNav>('ui-nav')).includes(`${name}.page`), false);
        assertEquals((await bert.execJson<ModuleEntry[]>('mod-list')).some((entry) => entry.name === name), false);
      } finally {
        anna.close();
        bert.close();
      }
      // The administrator is in neither group, and has it all.
      const own = await testCtx.server.createShellClient();
      try {
        assertEquals(`${(await own.exec(`hello-${id}`)).data}`.trim(), 'ahoy');
        assert(navIds(await own.execJson<UiNav>('ui-nav')).includes(`${name}.page`));
      } finally {
        own.close();
      }
    });

    await t.step('mod info names it to a member alone among what uses a module, and says the version of one needed to those who may use it', async () => {
      const [base, top] = [`base-${id}`, `top-${id}`];
      await admin.exec(`mkdir -p $MOD_PATH/${base} $MOD_PATH/${top} && echo '{"name":"${base}","version":"1.0.0"}' > $MOD_PATH/${base}/mod.json`);
      await admin.exec(`echo '{"name":"${name}","version":"1.2.3","dependencies":{"${base}":"^1.0.0"}}' > $MOD_PATH/${name}/mod.json`);
      await admin.exec(`echo '{"name":"${top}","version":"1.0.0","dependencies":{"${name}":"^1.0.0","${base}":"^1.0.0"}}' > $MOD_PATH/${top}/mod.json`);
      const anna = await testCtx.server.createShellClient({ username: `anna-${id}`, password: 'secret1' });
      const bert = await testCtx.server.createShellClient({ username: `bert-${id}`, password: 'secret1' });
      try {
        for (
          const [client, usedBy, state] of [[anna, [name, top], 'installed 1.2.3'], [admin, [name, top], 'installed 1.2.3'], [
            bert,
            [top],
            'kept to groups you are not in',
          ]] as const
        ) {
          assertEquals((await client.execJson<{ usedBy: string[] }>(`mod-info ${base}`)).usedBy, [...usedBy]);
          assertStringIncludes(await client.execString(`mod-info ${base}`, { json: false }), `Used by:     ${usedBy.join(', ')}\n`);
          const needs = await client.execString(`mod-info ${top}`, { json: false });
          assertStringIncludes(needs, `  ${name} ^1.0.0 (${state})\n`);
          assertStringIncludes(needs, `  ${base} ^1.0.0 (installed 1.0.0)\n`);
          // What a module says it needs is in its mod.json, which everyone it is for can read.
          assertEquals((await client.execJson<{ dependencies: Record<string, string> }>(`mod-info ${top}`)).dependencies, { [name]: '^1.0.0', [base]: '^1.0.0' });
        }
      } finally {
        anna.close();
        bert.close();
        await admin.exec(`rm -r $MOD_PATH/${base} $MOD_PATH/${top} && echo '{"name":"${name}","version":"1.0.0"}' > $MOD_PATH/${name}/mod.json`);
      }
    });

    await t.step('a setup problem tells of a module kept to groups only those who may use it, in mod list and in health', async () => {
      const [old, ring, away] = [`old-${id}`, `ring-${id}`, `away-${id}`];
      const manifest = (module: string, version: string, dependencies: Record<string, string>) =>
        admin.exec(`mkdir -p $MOD_PATH/${module} && echo '${JSON.stringify({ name: module, version, dependencies })}' > $MOD_PATH/${module}/mod.json`);
      const anna = await testCtx.server.createShellClient({ username: `anna-${id}`, password: 'secret1' });
      const bert = await testCtx.server.createShellClient({ username: `bert-${id}`, password: 'secret1' });
      const told = async (client: ShellClient, module: string, problem: string) => {
        const entry = (await client.execJson<ModuleEntry[]>('mod-list')).find((candidate) => candidate.name === module);
        assertEquals([entry?.setup?.ok, entry?.setup?.problems], [false, [problem]]);
        assertStringIncludes(await client.execString('mod-list --long', { json: false }), `  Problem: ${problem}\n`);
        const check = (await client.execJson<HealthAnswer>('health')).checks.find((candidate) => candidate.name === `module ${module}`);
        assertStringIncludes(check?.reason ?? '', `its setup failed: ${problem} (`);
      };
      try {
        await manifest(name, '2.3.4', {});
        await manifest(old, '1.0.0', { [name]: '^1.0.0' });
        assertEquals((await admin.exec(`mod-setup ${old}`)).success, false);
        for (const client of [anna, admin]) await told(client, old, `${old}: requires '${name}' ^1.0.0, but 2.3.4 is installed`);
        await told(bert, old, `${old}: requires '${name}' ^1.0.0, which is kept to groups you are not in`);

        // Installed, kept to the same group, and its folder away.
        await admin.exec(`ln -s ${MOD_INSTALL_PATH}/${away} $MOD_PATH/${away} && echo sailors-${id} > ${MODULE_GROUPS_PATH}/${away}.groups`);
        await manifest(old, '1.0.0', { [away]: '^1.0.0' });
        assertEquals((await admin.exec(`mod-setup ${old}`)).success, false);
        for (const client of [anna, admin]) {
          await told(client, old, `${old}: requires module '${away}' (^1.0.0), and there is no module in its folder ${MOD_INSTALL_PATH}/${away}`);
        }
        await told(bert, old, `${old}: requires '${away}' ^1.0.0, which is kept to groups you are not in`);

        await manifest(name, '2.3.4', { [ring]: '^1.0.0' });
        await manifest(ring, '1.0.0', { [name]: '^2.0.0' });
        await admin.exec('mod-setup --all');
        const seen = (await anna.execJson<ModuleEntry[]>('mod-list')).find((entry) => entry.name === ring)?.setup?.problems[0] ?? '';
        assertStringIncludes(seen, 'dependency cycle: ');
        assertStringIncludes(seen, name);
        await told(bert, ring, 'dependency cycle with a module kept to groups you are not in');
      } finally {
        anna.close();
        bert.close();
        for (const module of [old, ring, away]) await admin.exec(`mod-remove --force ${module}`);
        await manifest(name, '1.0.0', {});
        await admin.exec(`mod-setup ${name}`);
      }
    });

    await t.step("everyone's again: back in /etc/bashrc and /etc/ui/nav.d, the groups' files emptied of it", async () => {
      assertEquals((await admin.exec(`mod-groups ${name} --everyone`)).success, true);
      assertEquals(await exists(`${MODULE_GROUPS_PATH}/${name}.groups`), false);
      assertStringIncludes((await read('/etc/bashrc')) ?? '', bin);
      assertEquals(await exists(`${BASHRC_GROUPS_PATH}/sailors-${id}`), false);
      assertEquals(await exists(`${groupHomePath(`sailors-${id}`)}/${HOME_UI_NAV_D}/${name}.json`), false);
      assert(await exists(`${UI_NAV_D_PATH}/${name}.json`));
      const bert = await testCtx.server.createShellClient({ username: `bert-${id}`, password: 'secret1' });
      try {
        assertEquals(`${(await bert.exec(`hello-${id}`)).data}`.trim(), 'ahoy');
      } finally {
        bert.close();
      }
    });

    await t.step("a group's own setup reaches its members' shells, those open already at their next command", async () => {
      const anna = await testCtx.server.createShellClient({ username: `anna-${id}`, password: 'secret1' });
      const bert = await testCtx.server.createShellClient({ username: `bert-${id}`, password: 'secret1' });
      const show = 'echo "value=${SAILING:-unset}"';
      try {
        assertEquals((await anna.execString(show)).trim(), 'value=unset');
        await admin.exec(`echo 'export SAILING=yes' > ${BASHRC_GROUPS_PATH}/sailors-${id}`);
        assertEquals((await anna.execString(show)).trim(), 'value=yes');
        assertEquals((await bert.execString(show)).trim(), 'value=unset');
      } finally {
        anna.close();
        bert.close();
        await admin.exec(`rm ${BASHRC_GROUPS_PATH}/sailors-${id}`);
      }
    });

    await t.step('mod remove takes it out of every group and forgets its groups', async () => {
      await admin.exec(`mod-groups ${name} gardeners-${id}`);
      assertEquals((await admin.exec(`mod-remove --force ${name}`)).success, true);
      assertEquals(await exists(`${MODULE_GROUPS_PATH}/${name}.groups`), false);
      assertEquals((await read(`${BASHRC_GROUPS_PATH}/gardeners-${id}`))?.includes(bin) ?? false, false);
      assertEquals((await read(`${BASHRC_GROUPS_PATH}/admin`))?.includes(bin) ?? false, false);
      assertEquals(await exists(`${groupHomePath(`gardeners-${id}`)}/${HOME_UI_NAV_D}/${name}.json`), false);
    });
  } finally {
    await testCtx.teardown();
  }
});
