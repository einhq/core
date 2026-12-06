import type { ModuleBundle } from './module-ui.ts';
import { currentUiManifest, reloadUiManifest } from './module-ui.ts';
import type { UiManifest } from '@ui/ui-cache';
import { type ComponentType, createElement, useEffect, useSyncExternalStore } from 'react';

/**
 * Module bundles taken in place (EIN-2004): a module route draws its page through `routeComponent`,
 * which takes the page from the module's bundle as last loaded, and `swapModuleBundles` loads an
 * updated module's new bundle and stylesheet, whose pages are then drawn again with the new code,
 * the page itself, its URL and the shell staying. The shell's own: not lent to modules.
 */

/** Each module's bundle as last loaded, where from, and the stylesheet it came with: what its routes draw. */
const drawn = new Map<string, { bundle: ModuleBundle; url: string; css?: string }>();
/** How many of each module's pages are drawn now, on the page and its surfaces. */
const mounted = new Map<string, number>();
/** Counts each swap of bundles, for the routes to draw again; and who hears of one. */
let swaps = 0;
const swapListeners = new Set<() => void>();
const onSwap = (listener: () => void): () => void => {
  swapListeners.add(listener);
  return () => void swapListeners.delete(listener);
};

/** Resolves once the stylesheet has loaded (or failed to): a page is never drawn unstyled. */
export const loadStylesheet = (href: string): Promise<void> =>
  new Promise((resolve) => {
    if (document.querySelector(`link[rel="stylesheet"][href="${CSS.escape(href)}"]`)) return resolve();
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.onload = () => resolve();
    link.onerror = () => resolve();
    document.head.appendChild(link);
  });

/** Draw `module`'s routes from `bundle`, loaded from `url`, from now on, its stylesheet `css` taking the place of the one its last bundle came with. */
export const takeBundle = (module: string, bundle: ModuleBundle, url: string, css: string | undefined): void => {
  const old = drawn.get(module)?.css;
  if (old && old !== css) document.querySelector(`link[rel="stylesheet"][href="${CSS.escape(old)}"]`)?.remove();
  drawn.set(module, { bundle, url, ...(css ? { css } : {}) });
};

/** The page of route `id` as `module`'s bundle last loaded has it, or undefined before it has loaded. */
export const drawnPage = (module: string, id: string): ComponentType | undefined => drawn.get(module)?.bundle.routes[id]?.Component as ComponentType | undefined;

/** Whether any of `module`'s pages is drawn now. */
export const moduleDrawn = (module: string): boolean => (mounted.get(module) ?? 0) > 0;

/** What a module's routes are, as a string that changes when one is added, taken away or moved. */
const routesOf = (entry: UiManifest['modules'][string]): string => JSON.stringify(entry.routes.map((route) => [route.id, route.path]));

/**
 * Take in the module bundles EiN serves now, in place: read the manifest and the navigation again,
 * and for each module whose bundle the page has loaded and that changed, load its new stylesheet and
 * bundle, then draw its pages again from them. Answers false when that cannot be done and the page
 * must be loaded again instead: a module the page loaded went away, a module's routes changed (a
 * router keeps the routes it added), or a bundle did not load.
 */
export const swapModuleBundles = async (): Promise<boolean> => {
  const before = currentUiManifest();
  const after = await reloadUiManifest();
  if (!before || !after) return false;
  for (const [module, entry] of Object.entries(before.modules)) {
    const now = after.modules[module];
    if (now ? routesOf(now) !== routesOf(entry) : drawn.has(module)) return false;
  }
  const changed = [...drawn].flatMap(([module, had]) => {
    const now = after.modules[module];
    return now && (now.url !== had.url || now.css !== had.css) ? [[module, now] as const] : [];
  });
  try {
    const loaded = await Promise.all(changed.map(async ([module, entry]) => {
      if (entry.css) await loadStylesheet(entry.css);
      const bundle = await import(entry.url) as ModuleBundle;
      return { module, bundle, url: entry.url, css: entry.css };
    }));
    for (const { module, bundle, url, css } of loaded) takeBundle(module, bundle, url, css);
  } catch (error) {
    console.error('a module bundle could not be loaded in place', error);
    return false;
  }
  swaps++;
  for (const listener of swapListeners) listener();
  return true;
};

/**
 * A module route's page: the page its module's bundle last loaded has for it, drawn again (a new
 * component, so from scratch) when a swap brings another.
 */
const routeComponents = new Map<string, ComponentType>();
export const routeComponent = (module: string, id: string): ComponentType => {
  const key = `${module}\n${id}`;
  let made = routeComponents.get(key);
  if (!made) {
    made = function ModuleRoute(props: Record<string, unknown>) {
      useSyncExternalStore(onSwap, () => swaps);
      useEffect(() => {
        mounted.set(module, (mounted.get(module) ?? 0) + 1);
        return () => void mounted.set(module, (mounted.get(module) ?? 1) - 1);
      }, []);
      const Page = drawnPage(module, id);
      return Page ? createElement(Page, props) : null;
    };
    routeComponents.set(key, made);
  }
  return made;
};
