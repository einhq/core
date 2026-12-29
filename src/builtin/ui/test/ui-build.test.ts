/**
 * `ui-build` bundles a module's pages from the VFS: a fixture module written there, built,
 * then loaded the way the browser loads it — against a global holding what the shell lends.
 */

import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { ADMIN_ACCESS, createTestContext, type ShellClient } from '@ein/testing';
import * as React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import { renderToString } from 'react-dom/server';
import type { UiManifest } from '@ui/ui-cache';
import type { FileRegistryIf } from '../../../registries/file/types.ts';

const testCtx = createTestContext();

/**
 * An import line of a fixture source, put together at runtime: written out whole, the module
 * boundary test would read the fixture's imports as this file's own.
 */
const imp = (what: string, spec: string): string => `import ${what} ${'from'} ${JSON.stringify(spec)};`;

type Outcome = { state: string; error?: string };

Deno.test({ name: 'ui-build', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const { vfs } = await testCtx.setup();
  const client: ShellClient = await testCtx.server.createShellClient();
  const modules = `${(await client.exec('echo $MOD_PATH')).data}`.trim();
  const root = `${modules}/uifix`;
  const www = `${(await client.exec('echo $WWW_PATH')).data}`.trim();

  const put = async (path: string, text: string) => {
    await client.exec(`mkdir -p ${path.slice(0, path.lastIndexOf('/'))}`);
    if (!await vfs.exists(ADMIN_ACCESS, path)) {
      await vfs.create(ADMIN_ACCESS, 'file', path.slice(0, path.lastIndexOf('/')), path.slice(path.lastIndexOf('/') + 1));
    }
    const handle = await vfs.open(ADMIN_ACCESS, path, { mode: 'w' });
    try {
      await handle.write(new TextEncoder().encode(text));
    } finally {
      await handle.close();
    }
  };
  const read = async (path: string): Promise<string> => {
    const handle = await vfs.open(ADMIN_ACCESS, path, { mode: 'r' });
    try {
      return await new Response(handle.readable).text();
    } finally {
      await handle.close();
    }
  };
  const build = async (args: string): Promise<Record<string, Outcome>> => {
    const result = await client.exec(`ui-build ${args}`);
    // A failed build exits 1, and the API shell then hands its stdout back as `output`.
    const answer = result.success ? result.data : JSON.parse((result.rawResponse as { output: string }).output);
    return (answer as { modules: Record<string, Outcome> }).modules;
  };

  const routes: Record<string, string> = { '/things': 'ui/pages/things.tsx', '/things/:id': 'ui/pages/thing.tsx' };
  const putModJson = (name: string, extra: Record<string, string> = {}, workers?: Record<string, string>) =>
    put(
      `${modules}/${name}/mod.json`,
      JSON.stringify({
        name,
        version: '0.1.0',
        imports: { [`@${name}/greet`]: './lib/greet.ts' },
        exports: { './api': './lib/api.ts' },
        ui: { routes: { ...routes, ...extra }, ...(workers ? { workers } : {}) },
        nodeTypes: [
          { type: 'thing', label: 'Thing', category: 'content', root: '/archive/things', searchable: true, description: 'A thing.' },
          {
            type: 'gadget',
            label: 'Gadget',
            category: 'content',
            root: '/archive/gadgets',
            searchable: true,
            plural: 'Gizmos',
            noun: 'gizmo',
            pattern: 'album',
            icon: 'bolt',
            color: 'red',
            facts: [{ text: 'maker' }],
            description: 'A gadget.',
          },
          { type: 'part', label: 'Part', category: 'content', root: '/archive/parts', description: 'Not searched for.' },
        ],
      }),
    );

  try {
    await putModJson('uifix');
    await put(`${root}/lib/greet.ts`, 'export const greet = (name: string): string => `Hello ${name}`;\n');
    await put(`${root}/lib/api.ts`, `import type { Node } from '@ein/client';\nexport type Thing = { name: string; node?: Node };\n`);
    await put(
      `${root}/ui/pages/things.tsx`,
      [
        imp('type { Thing }', '@uifix/api'),
        imp('{ greet }', '@uifix/greet'),
        imp('{ Text }', '@mantine/core'),
        imp('styles', './things.module.css'),
        `export const handle = { fullBleed: true };`,
        `export default function Things() {`,
        `  const thing: Thing = { name: 'Anna Andersson' };`,
        `  return <Text className={styles.title}>{greet(thing.name)}</Text>;`,
        `}`,
      ].join('\n'),
    );
    await put(`${root}/ui/pages/things.module.css`, '.title { color: red; }\n');
    await put(
      `${root}/ui/pages/thing.tsx`,
      `${imp('{ useParams }', 'react-router-dom')}\nexport const loader = () => 'seven';\nexport default function Thing() {\n  return <p>{useParams().id}</p>;\n}\n`,
    );

    let manifest: UiManifest | undefined;

    await t.step('builds, and lists the routes in the manifest', async () => {
      const outcome = (await build('uifix')).uifix;
      assertEquals(outcome.state, 'built', outcome.error);
      manifest = JSON.parse(await read('/var/cache/ui/manifest.json')) as UiManifest;
      assertEquals(manifest.modules.uifix.routes, [{ id: 'uifix:/things', path: '/things' }, { id: 'uifix:/things/:id', path: '/things/:id' }]);
      const node = await vfs.get(ADMIN_ACCESS, manifest.modules.uifix.url.replace(/^\/file/, ''));
      assertEquals(node.attrs.mimetype, 'text/javascript');
      assertEquals(node.attrs.immutable, true);
    });

    await t.step('lists the node types marked searchable, by their plural', () => {
      assertEquals(manifest!.modules.uifix.search, [{ kind: 'thing', label: 'Things' }, { kind: 'gadget', label: 'Gizmos' }]);
      assertEquals(manifest!.search, [{ kind: 'device', label: 'Devices' }]);
    });

    await t.step('names every node type, by its noun or its label, with what it is drawn and told by', () => {
      assertEquals(manifest!.modules.uifix.types, {
        thing: { noun: 'thing' },
        gadget: { noun: 'gizmo', pattern: 'album', icon: 'bolt', color: 'red', facts: [{ text: 'maker' }] },
        part: { noun: 'part' },
      });
    });

    await t.step('its CSS modules carry the module name', async () => {
      const css = await read(manifest!.modules.uifix.css!.replace(/^\/file/, ''));
      assertStringIncludes(css, 'uifix_things_title');
    });

    await t.step('the bundle runs against what the shell lends', async () => {
      const stub = (names: string[]) => Object.fromEntries(names.map((name) => [name, () => null]));
      (globalThis as Record<string, unknown>).__EIN_UI__ = {
        'react': React,
        'react/jsx-runtime': jsxRuntime,
        'react-dom': {},
        'react-router-dom': { ...stub(['Outlet']), useParams: () => ({ id: '7' }) },
        '@mantine/core': { Text: (props: { className?: string; children?: unknown }) => React.createElement('span', props as never) },
        '@mantine/hooks': {},
        '@preact/signals-react': {},
        '@preact/signals-react/runtime': {},
        '@ein/api': {},
        '@ein/paths': {},
        '@ein/ui/components': {},
        '@ein/ui/hooks': {},
        '@ein/ui/lib': {},
        '@ein/ui/signals': {},
        '@ein/ui/theme': {},
      };
      const file = await Deno.makeTempFile({ suffix: '.js' });
      try {
        await Deno.writeTextFile(file, await read(manifest!.modules.uifix.url.replace(/^\/file/, '')));
        const bundle = await import(`file://${file}`) as {
          routes: Record<string, { Component: () => unknown; handle?: { fullBleed?: boolean }; loader?: () => unknown }>;
        };
        const things = bundle.routes['uifix:/things'];
        const html = renderToString(React.createElement(things.Component as never));
        assertStringIncludes(html, 'Hello Anna Andersson');
        assertStringIncludes(html, 'uifix_things_title');
        assertEquals(things.handle?.fullBleed, true);
        // What a page does not export is not the route's, not even as undefined.
        assertEquals(Object.keys(things).sort(), ['Component', 'handle']);
        const thing = bundle.routes['uifix:/things/:id'];
        assertEquals(renderToString(React.createElement(thing.Component as never)), '<p>7</p>');
        assertEquals(thing.loader?.(), 'seven');
      } finally {
        await Deno.remove(file);
        delete (globalThis as Record<string, unknown>).__EIN_UI__;
      }
    });

    await t.step('an unchanged module is not rebuilt', async () => {
      assertEquals((await build('uifix')).uifix.state, 'cached');
      assertEquals((await build('--all')).uifix.state, 'cached');
    });

    await t.step('a worker is a script of its own, with what it imports of the module, that runs in a worker', async () => {
      await putModJson('uifix', {}, { solver: 'ui/solver/worker.ts' });
      await put(`${root}/ui/solver/twice.ts`, 'export const twice = (text: string): string => `${text}, ${text}`;\n');
      await put(
        `${root}/ui/solver/worker.ts`,
        [
          imp('{ greet }', '@uifix/greet'),
          imp('{ twice }', './twice.ts'),
          `const scope = self as unknown as { onmessage: (event: MessageEvent<string>) => void; postMessage: (text: string) => void };`,
          `export const glue = () => import(${JSON.stringify('/file/usr/modules/uifix/glue.js')});`,
          `scope.onmessage = (event) => scope.postMessage(twice(greet(event.data)));`,
        ].join('\n'),
      );
      const outcome = (await build('uifix')).uifix;
      assertEquals(outcome.state, 'built', outcome.error);
      const entry = (JSON.parse(await read('/var/cache/ui/manifest.json')) as UiManifest).modules.uifix;
      const url = entry.workers?.solver ?? '';
      assert(/^\/file\/var\/cache\/ui\/uifix\/solver-[0-9a-f]{12}\.js$/.test(url), url);
      const node = await vfs.get(ADMIN_ACCESS, url.replace(/^\/file/, ''));
      assertEquals([node.attrs.mimetype, node.attrs.immutable], ['text/javascript', true]);
      assertEquals((await build('uifix')).uifix.state, 'cached');
      // A script EiN serves is the browser's to load when the worker imports it.
      assertStringIncludes(await read(url.replace(/^\/file/, '')), 'import("/file/usr/modules/uifix/glue.js")');

      const file = await Deno.makeTempFile({ suffix: '.js' });
      const worker = await Deno.writeTextFile(file, await read(url.replace(/^\/file/, ''))).then(() => new Worker(`file://${file}`, { type: 'module' }));
      try {
        const answer = new Promise<string>((resolve, reject) => {
          worker.onmessage = (event) => resolve(event.data);
          worker.onerror = (event) => reject(new Error(event.message));
        });
        worker.postMessage('Anna Andersson');
        assertEquals(await answer, 'Hello Anna Andersson, Hello Anna Andersson');
      } finally {
        worker.terminate();
        await Deno.remove(file);
      }
    });

    await t.step('the shell lends a worker nothing, and a worker has no stylesheet', async () => {
      const worker = `${root}/ui/solver/worker.ts`;
      const source = await read(worker);
      await put(worker, `${imp('{ Text }', '@mantine/core')}\nexport const text = Text;\n`);
      const lent = (await build('uifix')).uifix;
      assertEquals(lent.state, 'failed');
      assertStringIncludes(lent.error ?? '', `'@mantine/core' is not the module's own; a worker imports its module's own files`);
      await put(worker, `import ${JSON.stringify('../pages/things.module.css')};\n`);
      const styled = (await build('uifix')).uifix;
      assertEquals(styled.state, 'failed');
      assertStringIncludes(styled.error ?? '', `ui.workers['solver']: ui/pages/things.module.css is not a script`);
      await put(worker, source);
    });

    await t.step('a worker no longer named goes with its script', async () => {
      const url = (JSON.parse(await read('/var/cache/ui/manifest.json')) as UiManifest).modules.uifix.workers!.solver;
      await putModJson('uifix');
      assertEquals((await build('uifix')).uifix.state, 'built');
      assertEquals((JSON.parse(await read('/var/cache/ui/manifest.json')) as UiManifest).modules.uifix.workers, undefined);
      assertEquals(await vfs.exists(ADMIN_ACCESS, url.replace(/^\/file/, '')), false);
    });

    await t.step('a route may sit under a shell route', async () => {
      // The shell has /albums and /albums/:id; /albums/fixture beside them is the module's.
      await putModJson('uifix', { '/albums/fixture': 'ui/pages/new-album.tsx' });
      await put(`${root}/ui/pages/new-album.tsx`, `export default function NewThing() {\n  return <p />;\n}\n`);
      const beside = (await build('uifix')).uifix;
      assertEquals(beside.state, 'built', beside.error);
      const routes = (JSON.parse(await read('/var/cache/ui/manifest.json')) as UiManifest).modules.uifix.routes;
      assertEquals(routes.find((route) => route.path === '/albums/fixture'), { id: 'uifix:/albums/fixture', path: '/albums/fixture' });
    });

    await t.step('a page may not bring a package', async () => {
      await put(`${root}/ui/pages/extra.tsx`, `${imp('dayjs', 'dayjs')}\nexport const d = dayjs;\n`);
      await put(`${root}/ui/pages/thing.tsx`, `${imp('{ d }', './extra.tsx')}\nexport default function Thing() {\n  return <p>{String(d)}</p>;\n}\n`);
      const outcome = (await build('uifix')).uifix;
      assertEquals(outcome.state, 'failed');
      assert(outcome.error?.includes(`'dayjs' is neither lent by the shell nor the module's own`), outcome.error);
      await put(`${root}/ui/pages/thing.tsx`, `export default function Thing() {\n  return <p />;\n}\n`);
    });

    await t.step('a route is a path of literal and :param segments', async () => {
      await putModJson('uifix', { '/things/[id]': 'ui/pages/thing.tsx' });
      const outcome = (await build('uifix')).uifix;
      assertEquals(outcome.state, 'failed');
      assertStringIncludes(outcome.error ?? '', `'/things/[id]' is not a path below '/'`);
      await putModJson('uifix');
      assertEquals((await build('uifix')).uifix.state, 'built');
    });

    await t.step("a path is one module's", async () => {
      // uifix2 sorts after uifix, so it is the one left out.
      await putModJson('uifix2');
      for (const file of ['lib/greet.ts', 'lib/api.ts', 'ui/pages/things.tsx', 'ui/pages/things.module.css', 'ui/pages/thing.tsx']) {
        await put(`${modules}/uifix2/${file}`, (await read(`${root}/${file}`)).replaceAll('@uifix/', '@uifix2/'));
      }
      const outcomes = await build('uifix2');
      assertEquals(outcomes.uifix2, { state: 'failed', error: `/things is uifix's route already` });
      const listed = (JSON.parse(await read('/var/cache/ui/manifest.json')) as UiManifest).modules;
      assertEquals(['uifix' in listed, 'uifix2' in listed], [true, false]);
      await client.exec(`rm -rf ${modules}/uifix2`);
    });

    await t.step('a page imports what a module it depends on exports, and is built again when that changes', async () => {
      const dep = `${modules}/uidep`;
      const user = `${modules}/uiuser`;
      await put(`${dep}/mod.json`, JSON.stringify({ name: 'uidep', version: '0.1.0', exports: { './hello': './ui/hello.tsx' } }));
      await put(`${dep}/ui/hello.tsx`, `${imp('{ WORD }', './word.ts')}\nexport const Hello = () => <b>{WORD}</b>;\n`);
      await put(`${dep}/ui/word.ts`, `export const WORD = 'hello';\n`);
      await put(`${dep}/ui/secret.ts`, `export const SECRET = 1;\n`);
      const userModJson = (dependencies: Record<string, string>) =>
        put(`${user}/mod.json`, JSON.stringify({ name: 'uiuser', version: '0.1.0', dependencies, ui: { routes: { '/uiuser': 'ui/page.tsx' } } }));
      await userModJson({ uidep: '^0.1.0' });
      await put(`${user}/ui/page.tsx`, `${imp('{ Hello }', '@uidep/hello')}\nexport default function Page() {\n  return <Hello />;\n}\n`);

      const built = (await build('uiuser')).uiuser;
      assertEquals(built.state, 'built', built.error);
      assertEquals((await build('uiuser')).uiuser.state, 'cached');
      await put(`${dep}/ui/word.ts`, `export const WORD = 'hej';\n`);
      assertEquals((await build('uiuser')).uiuser.state, 'built');

      // Only what it exports, and only of a module it depends on.
      await put(`${user}/ui/page.tsx`, `${imp('{ SECRET }', '@uidep/secret')}\nexport default function Page() {\n  return <p>{SECRET}</p>;\n}\n`);
      assertEquals((await build('uiuser')).uiuser.state, 'failed');
      await put(`${user}/ui/page.tsx`, `${imp('{ Hello }', '@uidep/hello')}\nexport default function Page() {\n  return <Hello />;\n}\n`);
      await userModJson({});
      const unlisted = (await build('uiuser')).uiuser;
      assertEquals(unlisted.state, 'failed');
      assertStringIncludes(unlisted.error ?? '', `'@uidep/hello' is neither lent by the shell nor the module's own`);
      await client.exec(`rm -rf ${dep} ${user}`);
      await build('--all');
    });

    await t.step("writes the installation's third-party notices where the shell is served, and the manifest names them", async () => {
      await put(`${www}/ui/public/licences.txt`, 'EiN: third-party notices\n');
      await build('uifix');
      const text = await read('/var/cache/ui/licences.txt');
      assert(text.startsWith('EiN: third-party notices\n'), text);
      assertStringIncludes(text, "The modules' own packages (");
      assertEquals((JSON.parse(await read('/var/cache/ui/manifest.json')) as UiManifest).licences, '/file/var/cache/ui/licences.txt');
      await client.exec(`rm -rf ${www}/ui`);
    });

    await t.step('a stored file whose content is lost is made again, whichever module is built', async () => {
      const other = `${modules}/uiother`;
      await put(`${other}/mod.json`, JSON.stringify({ name: 'uiother', version: '0.1.0', ui: { routes: { '/uiother': 'ui/page.tsx' }, workers: { idle: 'ui/idle.ts' } } }));
      await put(`${other}/ui/page.tsx`, `${imp('styles', './page.module.css')}\nexport default function Page() {\n  return <p className={styles.other} />;\n}\n`);
      await put(`${other}/ui/page.module.css`, '.other { color: blue; }\n');
      await put(`${other}/ui/idle.ts`, 'self.onmessage = () => {};\n');
      await put(`${www}/ui/public/licences.txt`, 'EiN: third-party notices\n');
      assertEquals((await build('uiother')).uiother.state, 'built');

      const { file } = (vfs as unknown as { regs: { file: FileRegistryIf } }).regs;
      /** Take the content of a stored file away, and leave its node. */
      const lose = async (path: string) => assertEquals(await file.delete((await vfs.get(ADMIN_ACCESS, path)).id), true, path);
      const manifestNow = async () => JSON.parse(await read('/var/cache/ui/manifest.json')) as UiManifest;
      /** What is stored of the module: its `build.json`, and the bundle, stylesheet and worker of its last build. */
      const stored = async (): Promise<string[]> => {
        const { url, css, workers } = (await manifestNow()).modules.uiother;
        return ['/var/cache/ui/uiother/build.json', ...[url, css!, workers!.idle].map((one) => one.replace(/^\/file/, ''))];
      };

      for (const index of (await stored()).keys()) {
        const path = (await stored())[index];
        await lose(path);
        const outcomes = await build('uifix');
        assertEquals([outcomes.uifix.state, outcomes.uiother?.state], ['cached', 'built'], path);
        for (const file of await stored()) assert(await read(file), file);
      }
      for (const path of await stored()) await lose(path);
      assertEquals((await build('--all')).uiother.state, 'built');

      const before = await manifestNow();
      await lose('/var/cache/ui/manifest.json');
      await lose('/var/cache/ui/licences.txt');
      assertEquals(await build('uifix'), { uifix: { state: 'cached' } });
      assertStringIncludes(await read('/var/cache/ui/licences.txt'), 'EiN: third-party notices');
      assertEquals(await manifestNow(), before);

      // One cut short counts as lost, though its node still describes it whole.
      await file.replace((await vfs.get(ADMIN_ACCESS, '/var/cache/ui/licences.txt')).id, new Uint8Array(), {});
      await build('uifix');
      assertStringIncludes(await read('/var/cache/ui/licences.txt'), 'EiN: third-party notices');

      // Runs at once that each make it again leave the files of one of them, all of them.
      for (let round = 0; round < 5; round++) {
        await lose('/var/cache/ui/uiother/build.json');
        const outcomes = await Promise.all([build('uifix'), build('--all'), build('uiother')]);
        assertEquals(outcomes.filter((outcome) => outcome.uiother?.state === 'built').length, 1);
        for (const path of await stored()) assert(await read(path), path);
      }
      await client.exec(`rm -rf ${other} ${www}/ui`);
    });

    await t.step('--all forgets a module that is gone', async () => {
      await client.exec(`rm -rf ${root}`);
      // Other installed modules may have pages of their own; the fixture is what has to be gone.
      assertEquals('uifix' in await build('--all'), false);
      assertEquals('uifix' in (JSON.parse(await read('/var/cache/ui/manifest.json')) as UiManifest).modules, false);
      assertEquals(await vfs.exists(ADMIN_ACCESS, '/var/cache/ui/uifix'), false);
    });
  } finally {
    await testCtx.teardown();
  }
});
