# The module manifest (`mod.json`)

Part of the [module system](modules.md). That page explains how modules work; this one is the
reference for every field a module's `mod.json` can carry: what it is, what it looks like, and
what reads it. The type is `ModuleManifest` in
[src/modules/types.ts](../../src/modules/types.ts); `mod setup` validates a manifest
([validate.ts](../../src/modules/validate.ts),
[contributions/registry.ts](../../src/lib/contributions/registry.ts)) and refuses one that is
wrong, naming each bad entry.

Nothing in a manifest is code. Everything a module _does_ is in its folders (`bin/`, `services/`,
`pipelines/`, `ui/`, `docs/`); the manifest says who the module is, what it shares, and what it
adds to the machinery core already has.

## At a glance

| Field               | Group     | In one line                                                                                                         | Acts at                   |
| ------------------- | --------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| `name`              | identity  | the module's name; also its alias prefix (`@archive/…`)                                                             | always                    |
| `version`           | identity  | its semver version, which dependents' ranges are checked against                                                    | `mod setup`               |
| `description`       | identity  | one sentence for `mod list` and the docs                                                                            | display                   |
| `author`, `license` | identity  | free text                                                                                                           | display                   |
| `coreApi`           | identity  | the range of core's module contract it is written against                                                           | `mod setup`               |
| `exports`           | code      | the files other modules may import                                                                                  | load / check              |
| `imports`           | code      | its own private aliases and external packages                                                                       | load / check              |
| `dependencies`      | code      | modules it needs: their exports and commands                                                                        | `mod setup`               |
| `services`          | code      | services beside EiN it talks to, and the versions of them it speaks                                                 | install, `mod setup`      |
| `optionalServices`  | code      | services beside EiN it works without, and what each does for it                                                     | install, `mod setup`      |
| `config.options`    | settings  | the settings it owns, shown on the settings page                                                                    | `mod setup`               |
| `environment`       | reference | environment variables it reads, documented                                                                          | docs                      |
| `nodeTypes`         | reference | the node types it defines: documented, what an `@` completes to and the Search page finds, what the shell calls one | docs, runtime, `ui-build` |
| `roots`             | archive   | directories under `/archive` its content lives in                                                                   | `mod setup`               |
| `indexes`           | archive   | database indexes on node attrs it queries                                                                           | `mod setup`               |
| `ui.routes`         | browser   | its pages, by route                                                                                                 | `ui-build`                |
| `ui.open`           | browser   | which route opens a node of a type                                                                                  | `ui-build`                |
| `ui.shareLinks`     | browser   | which nodes a share link may open, and whether it shows them as an account sees them                                | `ui-build`                |
| `ui.workers`        | browser   | Web Workers its pages start, by name                                                                                | `ui-build`                |

"Acts at" says when the field matters. `mod setup` runs for every module at each boot, in
dependency order, so a `mod setup` field takes effect on the next deploy. "Runtime" means core
looks it up while running, from what `mod setup` registered. "load / check" means it is read when
a module's TypeScript is loaded, and by `deno task check` through the generated `deno.jsonc`.

The rest of this page goes through them in that order.

## Identity

### `name` (required)

The module's name: lower case, digits and hyphens. It is the directory under `/usr/modules/`,
the owner shown beside its settings, node types and commands, and the prefix of its aliases —
everything archive shares is imported as `@archive/…`.

### `version` (required)

Semver. Dependents name a range (`"archive": "^0.3.0"`), and `mod setup` refuses a dependent
whose range the installed version does not satisfy. As in a caret range, below 1.0.0 the minor
moves when something a dependent uses changes or goes, and the patch for anything else; from
1.0.0 the major and the minor. Each released version is tagged `v<version>` in the module's
repository, which is what `mod install <name>@v<version>` installs.

### `description`, `author`, `license`

Free text. `description` is shown by `mod list`, `mod info`, the settings page's Modules tab and
the documentation's modules page. Write it as what the module _is_ for a reader
("The archive: people and their family tree, locations and tracks, …").

### `coreApi`

The range of core's module contract the module is written against, as a semver range:
`"^0.1.0"`. Core's side is `MODULE_API_VERSION` in [types.ts](../../src/modules/types.ts).

The contract is what a module may use from core: `@ein/client`, `@ein/api`, `@ein/paths` and the
shell's kit `@ein/ui/*`. `src/client/contract.snapshot` lists every symbol in it, and a test fails
when the contract changes without the version and the snapshot changing with it: a compatible
bump for additions, a breaking one for anything changed or for a removal a module in the tree
names — and on a breaking bump, every module's `coreApi` too. Until the first official release the
modules in the tree are all there are, so removing a symbol none of them names is a compatible bump. Below 1.0.0 the minor is the breaking part and the patch the compatible one.
A module whose range the core does not satisfy is refused at `mod setup`; an absent `coreApi` is
accepted with a warning.

## Code: what a module shares and uses

These four decide what a module's TypeScript may import and which other modules' commands it may
run. One function, [resolve.ts](../../src/modules/resolve.ts), applies the rule for the loader
that runs `#!ts` bins, for `deno task sync:modules` (which writes the module's `deno.jsonc` from
these fields), and for the boundary test, so what type-checks, what runs and what the test
allows are the same thing. Never edit a module's `deno.jsonc`; edit `mod.json` and run
`deno task sync:modules`.

### `exports`

The module's public interface: `"./<name>": "./<file>"`. Another module imports the file as
`@<module>/<name>`, and only if it lists this module in `dependencies`. Nothing else in the module
is reachable from outside it.

```json
"exports": {
  "./api": "./lib/api.ts",
  "./people/genealogy": "./lib/people/genealogy.ts",
  "./people/types": "./types/people/mod.ts"
}
```

A module made of areas, as archive is, names an export after its area: `./people/genealogy` is
imported as `@archive/people/genealogy`. An export is also usable inside the module itself under
the same alias. Conventions:

- `./api` — the types of what the module's commands answer under `JSON_OUTPUT=1`, imported by its
  own pages and by other modules; `./<area>/api` for an area's. These files import nothing but
  other API files, so a browser page can import them without type-checking the module.
- `./<area>/types` — the area's node attr types (`types/<area>/mod.ts`).
- `./testing` — a test stand-in other modules' tests may use (ems's fake media service).

### `imports`

What the module's own code uses: private aliases into its own files, and external packages.

```json
"imports": {
  "@archive/media/face-match": "./lib/media/face-match.ts",
  "@std/path": "jsr:@std/path@^1.1.3",
  "pg": "npm:pg@^8.16.3"
}
```

A private alias is named after the module, `@<module>/…` (or `@<module>/<area>/…`), like its
exports; it is private because it is not in `exports`. A target is a path inside the module, or
a `jsr:`, `npm:` or `http(s):` package. Never a path into another module — that is what
`dependencies` and the other module's `exports` are for. Core's own map (`@ein/client`,
`@ein/paths` and the rest) is always available and not restated here.

An alias reaches _below_ itself only when it ends in `/` or is a package: `@archive/timeline`
mapping to a file says nothing about `@archive/timeline/facets`, which needs its own entry. This
is Deno's rule too.

### `dependencies`

Other modules this one needs, as name → semver range: `"dependencies": { "ems": "^0.2.0" }`. A
dependency is

- checked at `mod setup`: it must be installed, at a version in the range;
- set up first: modules are set up in dependency order, and the graph must have no cycle;
- the only way to import another module's `exports`;
- required to run another module's commands. The boundary test reads command names out of
  `execute(…)` strings, pipeline `command:` lines and shell scripts, and fails a call to a
  module not listed.

### `services`

Services beside EiN this module talks to, as name → caret range of the version of the service's
interface: `"services": { "ems": "^0.4.4" }`. Core runs none of them and knows none by name; the
installation does. `mod setup` checks only the field's form: a name, and a caret range, which names
the line whose newest release the installation runs (`^0.4.4` the line `0.4`, `^1.2.0` the line
`1`), so a service is updated together with the modules that use it. The module checks the version the
running service reports against the same range, and says so in its status when they disagree.
`mod list` gives the field as `serviceRanges`, which Settings → Modules shows on the module's
Overview. Where the installation has a supervisor (`CFG_SUPERVISOR_URL`), the `supervisor` commands
ask it for each service's state and the newer release it has, to install or remove one, or to update them: it holds the container engine's
socket, which core never gets, and core asks it for named services alone, never for an image, a
mount or a capability.

### `optionalServices`

Services beside EiN this module works without and does more with, as name → what the service does for
it, in a sentence: `"optionalServices": { "nominatim": "Looks addresses up on this machine." }`. There
is no range: the installation decides which version runs. `mod list` gives the field as it is, and
Settings → Modules shows the service with that sentence on the module's Overview, with Install where
the installation has a supervisor that knows it. Nothing says that the module needs it or that it is
missing.

## Settings and reference

### `config.options`

The settings the module owns. `mod setup` adds them to the live settings table and `mod remove`
drops them, so they appear on the settings page and in `config` without core knowing them. The
values are never in the manifest: they live in `/etc/config` (system) and `~/.config` (user),
and every shell sees them as environment variables. A module that wants a setting — its own or
core's — to have a value of its choosing writes it in its `etc/config` (below).

```json
{
  "key": "CFG_FACE_ATTACH_THRESHOLD",
  "scope": "system",
  "type": "number",
  "default": "0.55",
  "label": "Face match threshold",
  "description": "How similar two faces must be before one is attached to a known person. …",
  "group": "Faces",
  "restarts": ["models"]
}
```

| Key           | Meaning                                                                                                                           |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `key`         | the environment variable. `CFG_…` for system settings, `CFG_USER_…` for per-user ones                                             |
| `scope`       | `system` (one value, the administrator sets it) or `user` (each user their own)                                                   |
| `type`        | `string`, `number`, `boolean`, `select`, `mode`, `user`, `group`, `locale` or `secret`: the control and what `config set` accepts |
| `choices`     | the allowed values, for `select`                                                                                                  |
| `default`     | what applies when nothing is set. Always a string, never written to the file                                                      |
| `label`       | the setting's name on the settings page                                                                                           |
| `description` | what it does, for the reader of the settings page. Say what changes, not how it is implemented                                    |
| `group`       | the section of the settings page it is listed under                                                                               |
| `restarts`    | services that read it at start, restarted when it changes                                                                         |
| `restartNote` | shown after a change, for a value that takes effect later than when `config set` returns                                          |
| `emptyMeans`  | what an empty value means, when empty is a choice rather than "unset"                                                             |

A `secret` is a key to another service. It is named `CFG_…_KEY`, a name only a secret may have,
and has no default. No shell sees it, and the settings say only whether it is set; the module's
client reads it with `serviceKey` when it makes a request (Configuration in
[architecture.md](../architecture.md)).

### `environment`

Environment variables the module reads that are _not_ its settings, documented for `docs env`
and the documentation's environment page:

```json
{ "key": "SMHI_METOBS_URL", "kind": "option", "default": "https://opendata-download-metobs.smhi.se/api/version/1.0", "description": "…" }
```

`kind` says how the variable reaches its reader: `option` (nobody sets it; export it in a shell to
change a command's behaviour), `deployment`, `session`, `path`, `system` or `pipeline` — see
`EnvVarKind` in [reference/types.ts](../../src/lib/reference/types.ts). A module almost always
means `option`.

### `nodeTypes`

The node types the module defines, described for `docs node-types` and the documentation's
node-type page. Purely descriptive: a node type exists as soon as a node carries it, and one used
but described nowhere is still listed, with its count and no description.

```json
{ "type": "album", "label": "Album", "category": "content", "description": "A collection of photos and videos that behaves as a directory. …" }
```

`category` is `content` (what the archive holds), `structure` (what organises it) or `system`.

A type whose nodes live directly under one folder names it as `root`, and that makes it something
an `@` mention in the search box completes to, by its type:

```json
{ "type": "location", "label": "Location", "category": "content", "root": "/archive/locations", "description": "…" }
```

Typing `@ann` lists the names of nodes of every such type directly under its root that match.
`mod setup` registers the types with a root and `mod remove` drops them
([contributions/registry.ts](../../src/lib/contributions/registry.ts)); a type is the first
module's to claim it, and core's own come before any (`CORE_NODE_TYPES`: `device` under `/dev`). `completion-entity` answers from names kept in memory, listed once per type and kept up to date by the
VFS's events ([entity-names.ts](../../src/lib/entity-names.ts)), since it runs on every keystroke.

A type with a root may also be `searchable`: the Search page finds its nodes and offers it as a
choice of what to show, by its `plural` (the label with an `s` when there is none). `ui-build`
carries these into the UI manifest as the module's `search`, in the order of `nodeTypes`, so
without the module the page neither searches for its types nor names them; core's own are the
manifest's `search`, after every module's, and with fewer than two the choice is left out. The kind must be one the `search` command takes as `--kind`.

```json
{ "type": "person", "label": "Person", "category": "content", "root": "/archive/people", "searchable": true, "plural": "People", "description": "…" }
```

`ui-build` carries every type into the UI manifest as the module's `types`, for the shell to name
a node it does not know: its `noun` is what a sentence calls one (the access dialog's "Same
access as the place"), the label in lower case when not given, and its `pattern` is the `HatPattern`
of its pages, which a dialog about one of its nodes is headed in; without one, or with a name the
kit has no pattern for, the dialog takes the mixed one.

```json
{ "type": "location", "label": "Location", "noun": "place", "pattern": "location", "category": "content", "description": "…" }
```

On the Search page, where kinds stand side by side, a type's nodes are told from the others by its
`icon` (a [Tabler](https://tabler.io/icons) icon's name) and its `color` (one of Mantine's palette:
the ground its cards' names stand on). `facts` is what is said of one beside its name, read off its
attrs, a nested one dotted; the first that the node has is said:

| fact                                          | says                    |
| --------------------------------------------- | ----------------------- |
| `{ "when": "timeStart", "until": "timeEnd" }` | 12–14 Jun 1998          |
| `{ "born": "born", "died": "died" }`          | 1931 – 2004, or b. 1983 |
| `{ "minutes": "totalMinutes" }`               | 1 h 10 min              |
| `{ "text": "city" }`                          | what the attr holds     |

The page asks the search for those attrs with each hit (`search --fields cover --attrs …`), so a
module has no code of its own for its cards there. `coverWhole` has a cover drawn whole, over itself
blurred, instead of filling the card: for box art, which comes in every shape.

```json
{ "type": "recipe", "label": "Recipe", "icon": "chef-hat", "color": "red", "facts": [{ "minutes": "totalMinutes" }], "category": "content", "description": "…" }
```

## The archive

### `roots`

The directories directly under `/archive` the module's content lives in:
`["/archive/people", "/archive/albums", …]`. `mod setup` creates a missing one, owned by the
administrator and the users group, mode 771: everyone signed in may add content to it, and others,
a share link's holder among them, only pass through to what is shared with them. Nothing ever
removes one, so uninstalling a module does not delete content. No root may be declared by two modules. The module names its roots for
its own code and its dependents (archive's `@archive/paths`).

### `indexes`

Database indexes on node attrs, for the queries the module's data is asked. `mod setup` creates
each one if it is missing.

```json
{ "name": "device_taken_utc", "on": ["devicePath", "takenAtUtc"], "partial": "devicePath" }
```

| Key         | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`      | lower case, digits and `_`; the index is `<attrs table>_<name>_idx`                                                                                                                                                                                                                                                                                                                                                                                               |
| `on`        | the attrs, in order; a dotted path reaches into a nested attr (`relation.from`)                                                                                                                                                                                                                                                                                                                                                                                   |
| `partial`   | only nodes where this attr is set are indexed — small and cheap for an attr few nodes have                                                                                                                                                                                                                                                                                                                                                                        |
| `collation` | `bytes` (the default) or a language (`en`, `sv`): the order the attrs are held in, which must be the order a query asks for (`NodeQueryOrder.collation`) to use it                                                                                                                                                                                                                                                                                                |
| `using`     | `trigram`: a trigram index over one attr's text instead, with no collation, which serves `contains` (a substring anywhere in the text) and no order; the store also keeps statistics on the attr, so a query for an attr few rows carry reads the index. `statistics`: no index, only those statistics on one attr, with no collation or partial, for a condition no index serves that the planner would otherwise misjudge (`missing` on an attr few rows carry) |

## The browser

### `ui.routes`

The module's pages: each route path, with the file that draws it, relative to the module root.

```json
"ui": { "routes": { "/devices": "ui/device/pages/devices.tsx", "/devices/:id": "ui/device/pages/device.tsx" } }
```

A path is absolute below `/`, of literal and `:param` segments; `/` itself is the shell's home
page. The page's default export is its component. Core's `ui-build` bundles the pages
inside the running EiN whenever the modules change, and the shell loads the bundle the first time
one of the routes is opened. A path two modules give is refused. How the shell shows a route — as
the page, in a dialog, in the drawer or full screen — is the navigation's choice (`ui/nav.json`,
below), not the route's. [Module system](modules.md#module-system) has the details.

### `ui.workers`

Web Workers for the module's pages: each worker's name, with its script relative to the module
root, TypeScript or JavaScript. It needs `ui.routes`, whose pages start the workers.

```json
"ui": { "routes": { "/solver": "ui/pages/solver.tsx" }, "workers": { "solver": "ui/solver/worker.ts" } }
```

A name is letters, digits, `-` and `_`. `ui-build` bundles each worker into one ES module of its
own, with what it imports of the module's files and of its dependencies' exports; the shell lends
a worker nothing, so no React, Mantine or kit, and it imports no CSS. A page starts one with
`moduleWorker('<module>', 'solver')` from `@ein/ui/lib`, a dedicated worker of type `module`. Its
script goes out with the page's policy, not a file's sandbox, so the worker may `import()` scripts
from EiN, `fetch` and `XMLHttpRequest` its files (a range, synchronously) with the reader's session,
and compile WebAssembly. `deno task check` checks a TypeScript worker with the `webworker` library
instead of `dom` (`scripts/ui-workers.ts`).

### `ui.open`

Which route opens a node of a type, so the shell can link nodes it finds but does not know —
search results, completions, the node explorer's Open:

```json
"open": { "person": "/people/{name}", "album": "/albums/{path}", "track": "/devices/{parent}?tab=track" }
```

`{name}` is the node's last path segment, `{parent}` the one before it and `{path}` its whole path,
all URI-encoded. A type no
installed module names is not a link.

A key that is a folder, starting and ending with `/`, opens whatever is under it, whatever its type:
files of a module's own that are plain files to the VFS.

```json
"open": { "/etc/automations/": "/automations/{rest}" }
```

`{rest}` is the path after the folder without its extension (`hall-light` for
`/etc/automations/hall-light.yaml`, `media%2Fgpu-hot` for a deeper one). The longest folder a node
is under wins, and wins over its type.

A folder with `false` is left out of a shorter one, for files that are not what its page shows. What is
under it has no route, not its type's either, so the explorer opens a text file there in the editor:

```json
"open": { "/archive/documents/": { "route": "/documents?document={path}", "types": ["file"] }, "/archive/documents/types/": false }
```

A folder's route given as an object is for the node types in `types` alone: a subfolder there has no
route. What a file keeps in its own `metadata/` and `thumbnails/` has no folder's route either.

`depth` says how many levels below the folder the route's nodes are, when not any: 1 is what is
right in it. It keeps a route from what is below a file, such as an automation's own scripts, and
from a subfolder's files:

```json
"open": { "/etc/automations/": { "route": "/automations/{rest}", "types": ["file"], "depth": 1 } }
```

`extension` says what the names of the route's nodes end with, when not anything (`".yaml"`), so a
README beside a module's files is not taken for one of them.

### `ui.shareLinks`

Which nodes the access dialog offers a share link for, keyed as `ui.open` is — a node type, or a
folder starting and ending with `/`, the longest winning — and how the link opens one:

```json
"shareLinks": { "album": { "shows": "node" }, "/archive/dashboards/": { "shows": "account", "noun": "dashboard" }, "/archive/documents/": { "shows": "node", "noun": "document", "types": ["file"] }, "/archive/documents/types/": false }
```

`node` is a link that opens the node and what is below it, for a page that shows nothing from
elsewhere (an album). `account` is a display link (`share-link create --as`): the page shows what
other modules hold, so the link shows it as an account the person sharing picks sees it, and the
dialog asks which. `noun` is what the dialog calls the node, and `types` the node types under the
folder a link is offered for, when not all are (the files, not the folders they are in), and
`extension` what their names end with, as in `ui.open`. A folder with `false` is left out of the
links of a shorter one, for files that are not what its page shows, and what a file keeps in its own
`metadata/` and `thumbnails/` never gets a folder's link. A node no module names gets no link
in the dialog; `share-link` itself makes one for any node its caller may change.

## Not in the manifest: the module's folders

Some of what a module brings is found by where it is, not by a field:

| Folder                    | What `mod setup` does with it                                                                           |
| ------------------------- | ------------------------------------------------------------------------------------------------------- |
| `bin/`                    | added to every shell's `PATH`; each file is a command (a shell script or `#!ts` TypeScript)             |
| `services/<name>/`        | registered as a service: `start.sh` and `config.json` (`description`, `restartPolicy`, …)               |
| `pipelines/*.yaml`        | registered as pipeline definitions                                                                      |
| `ui/nav.json`             | linked as `/etc/ui/nav.d/<module>.json`: its sidebar and top-bar entries, panels, map styles and layers |
| `etc/config`              | linked as `/etc/config.d/<module>`: the module's own choice of settings, sourced before `/etc/config`   |
| `etc/<x>.d/`              | linked as `/etc/<x>.d/<module>`: what it gives whichever module reads `/etc/<x>.d/*` (`assistant.d`)    |
| `etc/` (the rest)         | copied into `/etc` when not already there, never overwritten                                            |
| `lib/`, `types/`, `test/` | ordinary source, reached through `imports` and `exports`                                                |
| `deno.jsonc`              | generated from `mod.json` by `deno task sync:modules`; never edited                                     |

A module's own figures on the system dashboard need no field either: the module samples them in a
service of its own into a metrics log, reads them back with a command, and draws them in a
`system.overview` panel from its `ui/nav.json`. A machine needs not even that: a device of class
`host` or `storage` with a machine's readings is drawn among the overview's machines, as ems's
`/dev/ems` is.

A node type with members of its own rules needs no field either. `search --under <node>` and core's
`members <node>` run `members-<type>` for the node's type when a command of that name is on `PATH`,
and list the node as a directory otherwise. Archive's `members-album` is why an album's imported
`files/` layout, linked members and stacks of similar photos come out right. It answers
`JSON_OUTPUT=1 members-<type> <path>` with a `ContainerListing` (`@ein/client`). A `#!ts` one runs
out of the caller's shell, since what it answers is kept for others, as a search provider's below.

Nor does a kind of subject. `search --subject <kind>:<ref>` runs `subject-<kind>` when a command of
that name is on `PATH`: `JSON_OUTPUT=1 subject-<kind> <ref>...` answers a `SubjectListing`
(`@ein/client`) — per ref, the subject's path and either `ids` (the media files it has) or a `match`
(`{ attr, value }`, an equality the store can page and count by itself), or an `error` saying what
to try instead. `search --group-by <kind>` asks the other way round: `JSON_OUTPUT=1 subject-<kind>
--of <file>`, the file holding the matching media's ids as a JSON array, answers a `SubjectsOf` —
each subject once, with its name unless nobody has named it, and per media id the subjects it has.
Archive's `subject-person`, `subject-location` and `subject-device` are why a person's faces and
tags, a location's links and a camera's `devicePath` find their media and are counted over a
search's matches, though core's `search` names none of them.

Nor does a search provider. Every `search-*` command on `PATH` is a candidate (archive's
`search-people`, `search-media`, …). `search` asks each `<command> --kinds`. Core's and
a module's `#!ts` commands are asked without the caller's variables, functions or `PATH`, and once:
the answer holds for everyone until EiN restarts. A module's script in bash, a command in any other
directory and one that failed are asked again at the next search. One answering
`{ "kinds": [...], "within": true?, "notWithin": true?, "unlisted": true?, "like": true? }` — what it
can return (`person`, `photo`, `album`, …), whether it can rank inside a given set of files, whether
it can leave out what lies under a directory, whether its kinds are found wherever they are,
unlisted trees included, and whether it can rank by a picture — is a provider,
anything else is left out. A search then asks the providers whose kinds it wants
`<command> '<words>' -l <limit>` (or, for `search --like`, those answering `like`,
`<command> --like <path> -l <limit>`), with `--not-within <dir>` once per unlisted tree to those
answering `notWithin`. What core's and a module's `#!ts` commands find is shared for up to a minute, until
a node changes, by callers who read the same and have the same `PATH` and settings, so they run in `/`
without the caller's functions, aliases and variables: of those, only the settings (`CFG_…`) and
`SEARCH_TRACE` reach them. Any other provider runs in the caller's shell, at each search. Each answers
a `SearchProviderResponse` (`@ein/api`): one row per hit and channel — what the hit was found by,
`name`, `picture`, `transcript` and so on — with a score on that channel's own scale and at most
`<limit>` rows per channel. `search` ranks each channel across the providers and fuses the ranks.
The prefix is therefore reserved: a command named
`search-*` that is not a provider should answer `--kinds` with `{ "kinds": [] }`.

Nor does what follows a rename. `user-rename` and `group-rename` run every `renamed-*` command on
`PATH` as the administrator, one after the other, once the account or group, its home and the
settings have the new name: `renamed-<x> user <from> <to>` or `renamed-<x> group <from> <to>`, both for an account with a
group of its own, the group first. A module that keeps usernames, group names or paths under
`/home/<user>` or `/groups/<group>` in its files writes the new one there. Uids and gids stay, so what goes by those needs none. Its
exit code says whether it did, and what it writes on stderr is passed on to whoever renames, a line
for each thing that is theirs to change by hand (`warnings` in the rename's answer); it finds nothing left to do when run again.

Nor does what follows a moved node. A softlink is re-pointed with the move; a path in a file's text is
not. The `path-follower` service hears of every node that is moved, whatever moved it, and through
`path-moved` runs every `moved-*` command on `PATH` as the administrator, one after the other:
`moved-<x> -`, with a line of JSON on stdin for each move in the order they were made,
`{"from": "/archive/albums/Sommar_2020", "to": "/archive/albums/Sommaren_I_Exempelby"}`; or by hand
`moved-<x> <from> <to>`. A module that keeps whole paths in its files writes the new ones there.
`readPathMoves(cmd)` reads either form and `followMoves(vfs, paths, moves)` answers which of the paths
it keeps have moved, and where to (`@ein/client`): one under a moved folder has, one that leads
somewhere still has not. What a module could not or should not change it says on stderr, which goes to the
service's log. One that fails is run again with the same moves, twice at most, so it finds nothing
left to do where it was done. A node put in a trash or taken out of one is no move here, as for links.

Nor do the home page's sections. `news`, `events` and `onthisday` each ask every command on `PATH`
named after them with a dash, under `JSON_OUTPUT=1`: `news-<x> --limit <n>`,
`events-<x> --today <YYYY-MM-DD> --days-ahead <a> --days-past <p> --limit <n>` and
`onthisday-<x> <MM-DD> --limit <n>`. Each answers a list of entries, `Provided<NewsEntry>`,
`Provided<EventEntry>` or `Provided<OnThisDayEntry>` (`@ein/api`): a `title`, the `route` of the
module's own page that draws the entry with what it draws in its query, the `path` of the node it
is about when there is one, and what orders it. Core
merges, orders and cuts the whole list, and the home page draws each entry at its route. A provider
that fails is named and skipped. These prefixes are reserved too: a command so named is asked.

Nor does choosing the command for a job only one may do. The search box's reading of words and
`docs find` each ask the command a core setting names: `CFG_SEARCH_PARSER`
(`<command> [--rules] <words>`, answering a `SearchParse`) and `CFG_COMMAND_FINDER`
(`<command> find <words> --limit <n>`, answering a `CommandFind`), and letting a phone in asks
`CFG_PHONE_UPLOADS` (`<command> <phone's name>`, answering a `PhoneUploads`: the folder its photos go
into) as the phone's person; all three types are in `@ein/api`. Empty, the default, is core's own
behaviour. A module sets them in its `etc/config`, a shell file of
`export KEY='value'` lines that `mod setup` links as `/etc/config.d/<module>` and `mod remove`
unlinks; archive's is

```sh
export CFG_SEARCH_PARSER='archive-parse'
export CFG_PHONE_UPLOADS='phone-uploads'
```

and the assistant's

```sh
export CFG_LANGUAGE_MODEL='llm-chat'
export CFG_COMMAND_FINDER='assistant-commands'
```

It is sourced before the administrator's `/etc/config`, so a value set on the settings page wins,
and the settings page shows a value that came from it as the module's.
