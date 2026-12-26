import { signal } from '@preact/signals-react';
import { type MapLayerEntry, type MapStyleEntry, type NavAction, type PanelEntry, type UiNav, withoutAppEntries } from '@ui/nav';
import { inEinApp } from '../lib/ein-app.ts';
import { execCommand } from './shell-client.ts';
import { preloadIcons } from '../lib/tabler-icons.ts';
import { lightboxRoute } from '../lib/lightbox-route.ts';
import { loadUiManifest, prefetchRoute, reloadUiManifest } from './module-ui.ts';
import { openDialog, openFullscreen, toggleDrawer } from './surface.ts';
export type {
  MapLayerEntry,
  MapLayerParams,
  MapStyleEntry,
  MapTiles,
  NavAction,
  NavLink,
  NavList,
  NavPlace,
  PanelEntry,
  ResolvedSection,
  ResolvedTopbarEntry,
  UiNav,
} from '@ui/nav';

/**
 * The sidebar and top bar, as `ui-nav` resolves them for this person: every module's
 * entries with the administrator's and their own changes laid over (src/builtin/ui/lib/nav.ts),
 * and those kept to the EiN app only inside it.
 *
 * Loaded with the auth check, before anything is drawn, so the shell never shows an empty
 * sidebar that fills in.
 */
export const uiNav = signal<UiNav>({ sections: [], topbar: [], panels: [], styles: [], layers: [], warnings: [] });

/** How many loads were started, and which of them `uiNav` holds. */
let loadsStarted = 0;
let loadDrawn = 0;

export async function loadNav(): Promise<void> {
  const load = ++loadsStarted;
  try {
    // The module manifest too, waited for with the navigation: it says which page opens which
    // node (`openRoute`), which a link drawn from the first page already needs.
    const [given] = await Promise.all([execCommand<UiNav>('ui-nav'), loadUiManifest()]);
    for (const warning of given.warnings) console.warn(`ui-nav: ${warning}`);
    const nav = inEinApp() ? given : withoutAppEntries(given);
    // Before the shell is drawn, so the page's own downloads (a grid's covers) cannot queue in
    // front of them: the icons (waited for), and the bundles of the module routes the top bar
    // and the sidebar open in a dialog, the drawer or full screen (not waited for). After a first
    // visit they come from the cache.
    for (const action of navActions(nav)) {
      const route = surfaceRoute(action);
      if (route) void prefetchRoute(route);
    }
    // So is the lightbox (media's), which any grid opens full screen.
    void prefetchRoute(lightboxRoute('/'));
    await preloadIcons([
      ...nav.sections.flatMap((section) => section.items.map((item) => item.icon)),
      ...nav.topbar.flatMap((entry) => [entry.icon, ...(entry.menu ?? []).map((row) => row.icon)]),
      ...nav.panels.flatMap((panel) => panel.icon ?? []),
    ]);
    // An answer asked for before the one drawn is older than it.
    if (load < loadDrawn) return;
    loadDrawn = load;
    uiNav.value = nav;
  } catch (error) {
    // No navigation is a broken-looking shell, but every page still works by its URL.
    console.error('ui-nav failed', error);
  }
}

/**
 * Load the module manifest and the navigation again, after a module is installed, updated or
 * removed: its sidebar and top-bar entries, panels and pages come and go without reloading the page.
 */
export async function reloadModuleUi(): Promise<void> {
  await reloadUiManifest();
  await loadNav();
}

/** Every action the navigation's entries take: the top bar's, its dropdowns' rows' and the sidebar links' moved there from the top bar. */
const navActions = (nav: UiNav): NavAction[] => [
  ...nav.topbar.flatMap((entry) => [entry, ...(entry.menu ?? [])]).flatMap((entry) => entry.action ?? []),
  ...nav.sections.flatMap((section) => section.items).flatMap((link) => link.action ?? []),
];

/** The panels a page shows at `slot` (`nodes.tools`, `system.tabs`, `stats.sections`, `search.explore`, …), in order. */
export const panelsOf = (slot: string): PanelEntry[] => uiNav.value.panels.filter((panel) => panel.slot === slot);

/** The styles a map offers, in order; the first is what a map shows when neither it nor its reader names another. */
export const mapStyles = (): MapStyleEntry[] => uiNav.value.styles;

/** The layers a map may draw over its style, in order. */
export const mapLayers = (): MapLayerEntry[] => uiNav.value.layers;

/** A panel's route, `{path}` filled with the node path the slot is about. */
export const panelRoute = (panel: PanelEntry, path = ''): string => panel.route.replaceAll('{path}', encodeURIComponent(path));

/** What an action can use of the app it runs in. */
export type ActionContext = { navigate: (to: string) => void };

/** `{key}` in a route, filled from a command's JSON answer. */
const fillRoute = (route: string, answer: unknown): string =>
  route.replace(/\{(\w+)\}/g, (_, key: string) => {
    const value = answer && typeof answer === 'object' ? (answer as Record<string, unknown>)[key] : undefined;
    return encodeURIComponent(value === undefined || value === null ? '' : String(value));
  });

/** The route an entry opens in a surface over or beside the page. */
const surfaceRoute = (action: NavAction): string | undefined =>
  'dialog' in action ? action.dialog : 'drawer' in action ? action.drawer : 'fullscreen' in action ? action.fullscreen : undefined;

/** Do what a navigation entry says. Resolves when it is done, so a button can show it working. */
export async function runNavAction(action: NavAction, ctx: ActionContext): Promise<void> {
  if ('dialog' in action) {
    openDialog(action.dialog);
    return;
  }
  if ('drawer' in action) {
    toggleDrawer(action.drawer);
    return;
  }
  if ('fullscreen' in action) {
    openFullscreen(action.fullscreen);
    return;
  }
  if ('run' in action) {
    const answer = await execCommand<unknown>(action.run);
    if (action.navigate) ctx.navigate(fillRoute(action.navigate, answer));
    return;
  }
  ctx.navigate(action.navigate);
}
