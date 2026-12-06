import { assertEquals } from '@std/assert';
import type { UiManifest } from '@ui/ui-cache';
import { uiRuntime } from '@ui/shared';
import { createMemoryRouter } from 'react-router-dom';
import { awaitModuleRoutes, modulePatcher } from '../../signals/module-ui.ts';
import { drawnPage, swapModuleBundles } from '../../signals/module-swap.ts';

/** A module whose bundle is a data URL with one route, `<name>/page` at `/<name>`, whose page draws `says`. */
const moduleUi = (name: string, says: string, path = `/${name}`) => ({
  url: `data:text/javascript,export const routes = { "${name}/page": { Component: () => "${says}" } };`,
  routes: [{ id: `${name}/page`, path }],
});

let manifest: UiManifest = { runtime: uiRuntime().id, modules: { swap: moduleUi('swap', 'first'), idle: moduleUi('idle', 'idle') } };

Deno.test('module routes: an updated module bundle is taken in place, unless its routes changed or a drawn module went away', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = () => Promise.resolve(new Response(JSON.stringify(manifest)));
  try {
    const router = createMemoryRouter(
      [{ id: 'root', path: '/', ...awaitModuleRoutes, children: [{ id: 'missing', path: '*' }] }],
      { patchRoutesOnNavigation: modulePatcher() },
    );
    router.initialize();
    await router.navigate('/swap');
    const route = router.state.matches.at(-1)?.route;
    assertEquals(route?.id, 'swap/page');
    // The route draws through its own component, which takes the page from the bundle last loaded.
    const drawsWith = route?.Component;
    assertEquals((drawnPage('swap', 'swap/page') as () => string)(), 'first');

    manifest = { ...manifest, modules: { ...manifest.modules, swap: moduleUi('swap', 'second') } };
    assertEquals(await swapModuleBundles(), true);
    assertEquals((drawnPage('swap', 'swap/page') as () => string)(), 'second');
    assertEquals(router.state.matches.at(-1)?.route.Component, drawsWith);
    // A module whose bundle was never loaded is left to load the new one when it is first drawn.
    assertEquals(drawnPage('idle', 'idle/page'), undefined);

    manifest = { ...manifest, modules: { ...manifest.modules, swap: moduleUi('swap', 'third', '/swapped') } };
    assertEquals(await swapModuleBundles(), false);

    manifest = { ...manifest, modules: { idle: manifest.modules.idle } };
    assertEquals(await swapModuleBundles(), false);
    router.dispose();
  } finally {
    globalThis.fetch = realFetch;
  }
});
