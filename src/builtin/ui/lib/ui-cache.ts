/**
 * Where module UI bundles live once `ui-build` has made them, and what the shell reads to
 * find them. It imports types alone: `ui-build` writes these and the browser reads them.
 */

import type { NodeTypeFact } from '@ein/api';

/** Built module bundles, one directory per module, beside the manifest. */
export const UI_CACHE_PATH = '/var/cache/ui';
export const UI_MANIFEST_PATH = `${UI_CACHE_PATH}/manifest.json`;
/** The installation's third-party notices: the image's, and the installed modules' own packages. */
export const UI_LICENCES_PATH = `${UI_CACHE_PATH}/licences.txt`;

/**
 * A module's route, as the shell patches it into its router before loading the module: its
 * path (`/devices/:id`) only. `id` keys the bundle's `routes` export, which supplies the rest
 * (`Component`, `loader`, `action`, `ErrorBoundary`, `handle`) when the route is first matched.
 */
export type ModuleRoute = { id: string; path: string };

/** A node type the Search page finds, and what its choice of what to show is called: `{ kind: 'person', label: 'People' }`. */
export type SearchableKind = { kind: string; label: string };

/**
 * What the shell calls a node of a type in a sentence, the pattern of its pages, and, among other
 * kinds, the icon and colour that mark it and what is said of it beside its name:
 * `{ noun: 'recipe', icon: 'chef-hat', color: 'red', facts: [{ minutes: 'totalMinutes' }] }`.
 */
export type NodeTypeLook = { noun: string; pattern?: string; icon?: string; color?: string; facts?: NodeTypeFact[]; coverWhole?: boolean };

/** One module in the manifest. */
export type ModuleUi = {
  /** The bundle's URL (`/file/var/cache/ui/<module>/<hash>.js`). */
  url: string;
  /** Its stylesheet's, when its sources import CSS. */
  css?: string;
  routes: ModuleRoute[];
  /** Its workers' scripts, by name (`mod.json` `ui.workers`): `{ "solver": "/file/var/cache/ui/<module>/solver-<hash>.js" }`. */
  workers?: Record<string, string>;
  /**
   * Which of its routes opens a node of a type (`mod.json` `ui.open`): `{ "person": "/people/{name}" }`; a folder's may name the
   * node types it is for, and `false` is a folder left out.
   */
  open?: Record<string, string | { route: string; types?: string[]; depth?: number; extension?: string } | false>;
  /** Which nodes a share link may open, and how (`mod.json` `ui.shareLinks`): `{ "album": { "shows": "node" } }`; `false` for a folder left out. */
  shareLinks?: Record<string, { shows: 'node' | 'account'; noun?: string; types?: string[]; extension?: string } | false>;
  /** Its node types, by type (`mod.json` `nodeTypes`): what the shell calls one, the pattern its dialogs are headed in, and what marks one among other kinds. */
  types?: Record<string, NodeTypeLook>;
  /** Its node types the Search page finds (`mod.json` `nodeTypes` marked `searchable`), in their order. */
  search?: SearchableKind[];
  /**
   * The gids of the groups it is kept to (`mod groups`), when it is not everyone's: its routes are
   * a reader's when the reader is in one of them or an administrator. In the manifest only.
   */
  gids?: number[];
};

/** `/var/cache/ui/manifest.json`. */
export type UiManifest = {
  /** The id of the shell runtime the bundles were built against. */
  runtime: string;
  modules: Record<string, ModuleUi>;
  /** Core's own node types the Search page finds (`CORE_NODE_TYPES` marked `searchable`), whatever is installed. */
  search?: SearchableKind[];
  /** The URL of the installation's third-party notices, when `ui-build` has written them. */
  licences?: string;
};

/** `/var/cache/ui/<module>/build.json`: one module's last build, and what it was built from. */
export type ModuleBuild = ModuleUi & { key: string };
