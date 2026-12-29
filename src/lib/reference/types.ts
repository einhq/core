/**
 * What the documentation says about the parts of an installation that are not commands or
 * settings: its node types and its environment variables.
 *
 * Commands describe themselves (`CmdSpec`) and settings are described where they are registered
 * (`ConfigOption`); a node type is a free-form string and an environment variable is read
 * wherever it is needed, so neither has a location of its own. Core describes its own here
 * (`node-types.ts`, `environment.ts`), and a module describes its own in `mod.json` under the
 * same shapes, so `docs node-types` and `docs env` answer for whatever is installed.
 */

/** Where a node type sits: what the archive is made of, how it is arranged, or how it runs. */
export type NodeTypeCategory = 'content' | 'structure' | 'system';

export type NodeTypeDoc = {
  /** The `type` string on the node — `album`. */
  type: string;
  /** What a reader calls it — "Album". */
  label: string;
  description: string;
  category: NodeTypeCategory;
  /**
   * The folder the type's nodes live directly under (`/archive/people`). A type with a root is
   * what an `@` completes to.
   */
  root?: string;
  /**
   * The Search page finds nodes of this type and offers it as a choice of what to show. Needs a
   * `root`, and a type the `search` command knows (`--kind`).
   */
  searchable?: boolean;
  /** What a reader calls several of them — "People"; the label with an `s` when not given. */
  plural?: string;
  /** What a sentence calls one — "place" for a location; the label in lower case when not given. */
  noun?: string;
  /** The pattern (`HatPattern`) of the type's pages, which a dialog about one of its nodes is headed in — `album`. */
  pattern?: string;
  /** What marks one where kinds are mixed, as on the Search page: a Tabler icon's name — `chef-hat`. */
  icon?: string;
  /** The colour it is told from the other kinds by there, one of Mantine's palette — `red`; gray when not given. */
  color?: string;
  /** What is said of one beside its name there: the first of these its attrs have. */
  facts?: NodeTypeFact[];
  /** Its cover is drawn whole there rather than filling its card: for box art, which is cut to no shape. */
  coverWhole?: boolean;
};

/**
 * One thing to say of a node, by the attrs it is read off, a nested one dotted
 * (`autoAlbum.timeStart`): when it was, whose years those are, how many minutes it takes, or what
 * the attr holds as it is.
 *
 * - `{ "when": "timeStart", "until": "timeEnd" }` — "12–14 Jun 1998"
 * - `{ "born": "born", "died": "died" }` — "1931 – 2004", "b. 1983"; a year its `<attr>Qualifier` calls `about` is "~1931"
 * - `{ "minutes": "totalMinutes" }` — "1 h 10 min"
 * - `{ "text": "city" }`
 */
export type NodeTypeFact = { when: string; until?: string } | { born: string; died?: string } | { minutes: string } | { text: string };

/**
 * How a variable reaches whatever reads it.
 *
 * - `deployment`: the EiN process's own environment, read once at start. Not in any shell, and
 *   never echoed back: `POSTGRES_URL` carries the database password.
 * - `session`: set for every shell by the server that opened it.
 * - `path`: the tree's layout, exported into `/etc/bashrc` at boot.
 * - `system`: the rest of what boot exports for scripts: the built-in accounts, the host
 *   directories the tiers are on.
 * - `option`: nobody sets it for you; export it in a shell to change how a command behaves there.
 * - `pipeline`: set for a pipeline step by the event that started it.
 */
export type EnvVarKind = 'deployment' | 'session' | 'path' | 'system' | 'option' | 'pipeline';

export type EnvVarDoc = {
  key: string;
  kind: EnvVarKind;
  description: string;
  /** What the reader falls back to when it is unset. */
  default?: string;
};

/** A description as `docs` reports it: with the module that declared it, absent for core's own. */
export type Owned<T> = T & { owner?: string };
