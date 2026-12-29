import type { ConfigOption } from '../lib/config/types.ts';
import type { EnvVarDoc, NodeTypeDoc } from '../lib/reference/types.ts';
import type { IndexDecl } from '../lib/contributions/types.ts';
import type { RepairDecl } from '../lib/repairs/types.ts';

/**
 * Module manifest schema (mod.json)
 *
 * Fields prefixed with _ are managed by the system and should not
 * be manually edited by module authors.
 */
export type ModuleManifest = {
  name: string;
  version: string;
  description?: string;
  author?: string;
  license?: string;

  /**
   * Semver range of `@ein/client` this module is written against.
   *
   * Checked against MODULE_API_VERSION at `mod setup`. Absent means "unversioned" and is
   * accepted with a warning.
   */
  coreApi?: string;

  /**
   * The module's public interface: `./<name>` -> a file inside the module.
   *
   * Another module imports it as `@<this module>/<name>`, and only if it lists this module in
   * its `dependencies`. Nothing else in the module is reachable from outside. See
   * `src/modules/resolve.ts` for the whole rule.
   */
  exports?: Record<string, string>;

  /**
   * What the module's own code uses: private aliases into its own files (`./…`) and external
   * packages (`jsr:`, `npm:`), merged over core's base map. Never a path into another module —
   * that is what `dependencies` and the other module's `exports` are for.
   *
   * A module distributed from its own repository cannot add entries to core's `deno.jsonc`,
   * which is read once at process start — so it declares its imports here instead and the
   * loader rewrites them to absolute jsr:/npm:/file: URLs.
   */
  imports?: Record<string, string>;

  /**
   * Other modules this one needs, as name -> semver range. Verified at `mod setup`, and the
   * only modules whose `exports` this one may import or whose commands it may run.
   */
  dependencies?: Record<string, string>;

  /**
   * Services beside EiN this module talks to, as name -> caret range of the version of the
   * service's interface: `{ "ems": "^0.4.4" }`. Core runs none of them; the installation reads
   * the field to pull the image of a service at the line its modules ask for, and the module
   * checks the version the running service reports.
   */
  services?: Record<string, string>;

  /**
   * Services beside EiN this module works without and does more with, as name -> what the service
   * does for it, in a sentence: `{ "nominatim": "Looks addresses up on this machine." }`. Settings
   * offers to install one, and nothing says it is missing.
   */
  optionalServices?: Record<string, string>;

  /**
   * Settings this module owns, registered into the live option table at `mod setup`
   * and dropped again at `mod remove`.
   *
   * A module that owns a knob owns its description too: core has no business knowing
   * what a captioning VRAM floor is, and the settings UI is generated from this table,
   * so a module's options appear in it without core changing.
   *
   * The values themselves are never here — they live in `/etc/config` and
   * `$HOME/.config`. This is the label, the type, the default, and which of the
   * module's services have to be restarted when it changes.
   */
  config?: {
    options?: ConfigOption[];
  };

  /**
   * The drop-in directories this module's services read, by name (`media-worker.d`): `/etc/<name>`,
   * where `mod setup` links every module's `etc/<name>/` as `/etc/<name>/<module>`. A service reads
   * them as it starts, so `restarts` names this module's services that read each: `mod install`
   * restarts those that run once it has put in place a module whose drop-ins there are new or
   * changed, and `mod remove` once it has removed one that had some.
   */
  dropIns?: Record<string, { restarts?: string[] }>;

  /**
   * SHA-256 checksums of the versions of an `etc/` file that `mod setup` may find in `/etc` without
   * a record of having put them there, by the file's name: those shipped to a core that kept none,
   * contract 0.16.33 and before. A copy that is one of them is replaced by this version's, as a recorded one is.
   */
  etcVersions?: Record<string, string[]>;

  /**
   * The node types this module defines, described for a reader: what `docs node-types` and the
   * documentation's node-type page say about them. A type in use but described nowhere is still
   * listed, with its count and no description. A type with a `root` is what an `@` completes to,
   * by its type.
   */
  nodeTypes?: NodeTypeDoc[];

  /**
   * Environment variables this module reads other than its `config` settings, which describe
   * themselves: what `docs env` and the documentation's environment page say about them.
   */
  environment?: EnvVarDoc[];

  /** Store indexes on this module's attrs, created at `mod setup`. */
  indexes?: IndexDecl[];

  /**
   * What mends data an earlier release of this module stored wrong: each is run once by itself on every
   * installation, after the update that brings it (the `repairs` service).
   */
  repairs?: RepairDecl[];

  /** The archive roots this module's content lives under (`/archive/people`), created at `mod setup`. */
  roots?: string[];

  /**
   * Browser UI contributed by this module: `routes`, each route's path with the page file that
   * draws it, relative to the module root (`{ "/devices/:id": "ui/device/pages/device.tsx" }`). The ui
   * module's `ui-build` bundles the pages from the installed module and the shell loads the
   * bundle when one of its routes is
   * first opened — as the page, in the dialog, in the drawer or full screen, which is the
   * navigation's to say: the module's `ui/nav.json`, linked by `mod setup`.
   */
  ui?: {
    routes?: Record<string, string>;
    /**
     * Which route opens a node of a type, for the shell's links to nodes it finds but does not
     * know (search results, the header's completions, the node explorer's Open):
     * `{ "person": "/people/{name}", "album": "/albums/{path}" }`, `{name}` the node's last path
     * segment, `{parent}` the one before it and `{path}` its whole path, all URI-encoded. A type no module names is not linked.
     * A key that is a folder, starting and ending with `/`, opens whatever is under it, whatever its
     * type: `{ "/etc/automations/": "/automations/{rest}" }`, `{rest}` the path after the folder
     * without its extension. The longest such folder wins, and wins over the node's type. A folder may name
     * the node types its route is for, when not all under it
     * (`"/archive/documents/": { "route": "/documents?document={path}", "types": ["file"] }`), and how many levels
     * below it those nodes are, when not at any: `depth` 1 for what is right in it, so not what is below a file
     * there (`"/etc/automations/": { "route": "/automations/{rest}", "types": ["file"], "depth": 1 }`), and the `extension`
     * their names end with, when not any (`".yaml"`), so not a README beside them. What a file keeps in
     * its own `metadata/` and `thumbnails/` has no folder's route. A folder with
     * `false` is left out: what is under it has no route, not a shorter folder's nor its type's
     * (`"/archive/documents/types/": false`).
     */
    open?: Record<string, string | { route: string; types?: string[]; depth?: number; extension?: string } | false>;
    /**
     * Which nodes a share link may open, keyed as `open` is (a type, or a folder starting and ending
     * with `/`): a node whose page shows nothing outside it gets a link that opens just it
     * (`"album": { "shows": "node" }`); one whose page shows what other modules hold gets a link that
     * shows it as an account sees it (`"/archive/dashboards/": { "shows": "account" }`, a display
     * link). `noun` is what the access dialog calls it, and `types` the node types a folder's key is for, when
     * not all under it (`"/archive/documents/": { "shows": "node", "types": ["file"] }`), and `extension` what their
     * names end with, when not anything. A folder with `false` is left out of a
     * shorter one's links (`"/archive/documents/types/": false`), and so is what a file keeps in its own `metadata/` and
     * `thumbnails/`. A node no module names gets no link.
     */
    shareLinks?: Record<string, ShareLinkKind | false>;
    /**
     * Web Workers for its pages, by name, each with its script relative to the module root,
     * TypeScript or JavaScript: `{ "solver": "ui/solver/worker.ts" }`. `ui-build` bundles each into an ES
     * module of its own, with what it imports of the module's files and its dependencies' exports
     * (the shell lends a worker nothing), and a page starts one with the kit's `moduleWorker`.
     */
    workers?: Record<string, string>;
  };
};

/** How a share link opens a node a module names in `ui.shareLinks`. */
type ShareLinkKind = { shows: 'node' | 'account'; noun?: string; types?: string[]; extension?: string };

export const MOD_JSON_NAME = 'mod.json';

/**
 * Version of the `@ein/client` contract this core provides.
 *
 * Below 1.0.0, bump the patch for additive changes to `src/client/mod.ts` and the minor for
 * anything a module could be broken by (a caret range `^0.1.0` takes 0.1.x only); removing a symbol
 * no module in the tree names is additive until the first official release. Modules
 * declare the range they accept as `coreApi`.
 *
 * An EiN that runs reads it in this file of a release it does not run yet (`readCoreApi`), so it
 * stays here, a literal on one line.
 */
export const MODULE_API_VERSION = '0.16.83';

/** The settings a module declares. */
export const manifestConfigOptions = (manifest: ModuleManifest): ConfigOption[] => manifest.config?.options ?? [];
