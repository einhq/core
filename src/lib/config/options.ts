import { NAME_LANGUAGES } from '../../vfs/query.ts';
import type { ConfigOption } from './types.ts';

/**
 * Core's own configuration options.
 *
 * A module declares its options in its `mod.json` instead, and `mod setup`
 * registers them into the same table — so `ems`'s service address and
 * archive's worker capacities stay with their owners. See `registry.ts`.
 *
 * The table holds no values. It is the label/validation/restart map: what a
 * key is called in plain language, what `config set` will accept for it, and
 * which services read it at start and therefore have to be restarted for a
 * change to land. The values live in `/etc/config` and `$HOME/.config`.
 */
export const CORE_OPTIONS: ConfigOption[] = [
  /* Language */
  {
    key: 'CFG_LANGUAGE',
    scope: 'system',
    type: 'select',
    choices: [...NAME_LANGUAGES],
    default: 'en',
    label: 'Archive language',
    description: 'The language the archive is kept in: the order names are sorted in, the words it offers as labels, and how it describes how two people are related.',
    group: 'Language',
  },
  {
    key: 'CFG_TIME_LOCALE',
    scope: 'system',
    type: 'locale',
    default: 'sv-SE',
    label: 'Date and time format',
    description:
      'How dates and times are written in the browser, as a locale: sv-SE writes 2026-11-09 13:26 and 9 nov. 2026, en-SE 2026-11-09, 13:26 and 9 Nov 2026, en-GB 09/11/2026, 13:26, en-US 11/9/2026, 1:26 PM. Each person may choose their own.',
    group: 'Language',
  },

  /* Maps */
  {
    key: 'CFG_MAP_CENTER',
    scope: 'system',
    type: 'position',
    default: '51.5074, -0.1278, 11',
    label: 'Where maps open',
    description:
      'The place a map opens on when it has nothing of its own to show, such as the Map page without a place in its address, and how close it looks: a latitude, a longitude and a zoom from 2 (the world) to 18 (a house). Each person may choose their own.',
    group: 'Maps',
  },

  /* Sessions */
  {
    key: 'CFG_SESSION_MAX_AGE_SEC',
    scope: 'system',
    type: 'number',
    default: '86400',
    label: 'Session cookie lifetime',
    description: 'How long a browser keeps its session cookie. Refreshed on every navigation, so this bounds idleness rather than total session age.',
    group: 'Sessions',
  },
  {
    key: 'CFG_SESSION_EXPIRES_SEC',
    scope: 'system',
    type: 'number',
    default: '43200',
    label: 'Session expiry',
    description:
      'How long after its last activity a session is collected by the reaper. A session keeps the value it was created with; one holding an open terminal is never collected, whatever this says.',
    group: 'Sessions',
  },
  {
    key: 'CFG_LINK_SESSION_EXPIRES_SEC',
    scope: 'system',
    type: 'number',
    default: '2592000',
    label: 'Share link session expiry',
    description:
      "How long a browser that opened a share link keeps it while unused: its cookie, and its session after its last activity. Never past the link's own end. A screen showing a dashboard is rarely reloaded, so this is longer than a sign-in's.",
    group: 'Sessions',
  },
  {
    key: 'CFG_TERMINAL_RECONNECT_GRACE_SEC',
    scope: 'system',
    type: 'number',
    default: '300',
    label: 'Terminal reconnect grace',
    description:
      'How long an interactive terminal survives without a browser connection, allowing reloads and short network interruptions to reattach. A change applies from the next disconnect.',
    group: 'Sessions',
  },
  {
    key: 'CFG_SESSION_REAP_INTERVAL',
    scope: 'system',
    type: 'number',
    default: '3600',
    label: 'Session cleanup interval (seconds)',
    description: 'How often expired sessions and stranded terminals are collected, and share links turned off that expired or whose node was deleted for good.',
    group: 'Sessions',
    restarts: ['session-reaper'],
  },
  {
    key: 'CFG_SSH_PASSWORD_AUTH',
    scope: 'system',
    type: 'boolean',
    default: 'true',
    label: 'Passwords over SSH and SFTP',
    description:
      "Whether the SSH and SFTP server accepts an account's password, or only a key from its ~/.ssh/authorized_keys. Off, it does not offer passwords and refuses them; connections already signed in stay. Turn it off before port 2222 is reachable from the internet.",
    group: 'Sessions',
  },

  /* Processing */
  {
    key: 'CFG_PIPELINE_MAX_CONCURRENT',
    scope: 'system',
    type: 'number',
    default: '4',
    label: 'Pipeline steps in parallel',
    description: 'How many inline pipeline steps the engine runs at once. Steps that are GPU- or CPU-heavy go to a worker pool instead and are bounded separately.',
    group: 'Processing',
    restarts: ['pipeline-engine'],
  },
  {
    key: 'CFG_PIPELINE_STEP_QUIET_MS',
    scope: 'system',
    type: 'number',
    default: '1800000',
    label: 'Quiet step warning (ms)',
    description:
      'How long a running pipeline step may go without writing any output before the pipeline overview flags it. A flagged step keeps running: no step is ever stopped for taking long.',
    group: 'Processing',
  },
  {
    key: 'CFG_PIPELINE_TRIGGER_CONCURRENCY',
    scope: 'system',
    type: 'number',
    default: '4',
    label: 'Trigger concurrency',
    description: 'How many pipeline triggers the engine evaluates at once against incoming VFS events.',
    group: 'Processing',
    restarts: ['pipeline-engine'],
  },
  {
    key: 'CFG_PIPELINE_CONSUME_CONCURRENCY',
    scope: 'system',
    type: 'number',
    default: '4',
    label: 'Queue consume concurrency',
    description: 'How many queue entries the engine consumes in parallel.',
    group: 'Processing',
    restarts: ['pipeline-engine'],
  },
  {
    key: 'CFG_PIPELINE_ENTRY_ADMISSION_PERCENT',
    scope: 'system',
    type: 'number',
    default: '0',
    label: 'Entry pipeline reservation (%)',
    description: 'Share of trigger claims that first try pipelines declaring options.entryPoint. Empty reserved claims fall back to the ordinary fair rotation.',
    group: 'Processing',
    restarts: ['pipeline-engine'],
  },
  {
    key: 'CFG_PIPELINE_MAX_ADMITTED_STEPS',
    scope: 'system',
    type: 'number',
    default: '',
    emptyMeans: '25 × pipeline steps in parallel',
    label: 'Steps held in flight',
    description:
      'How many dispatched steps the engine holds in memory before it stops claiming triggers. Work beyond it waits in the pool, where it costs nothing. Empty means 25 times the pipeline steps in parallel.',
    group: 'Processing',
    restarts: ['pipeline-engine'],
  },
  {
    key: 'CFG_PIPELINE_MAX_OPEN_INSTANCES',
    scope: 'system',
    type: 'number',
    default: '5000',
    label: 'Pipeline instances held open',
    description:
      'How many pipeline instances the engine holds open at once, including those waiting on a worker pool. Every stuck sweep re-advances each open instance, so raise it together with the sweep interval.',
    group: 'Processing',
    restarts: ['pipeline-engine'],
  },
  {
    key: 'CFG_PIPELINE_STUCK_SWEEP_MS',
    scope: 'system',
    type: 'number',
    default: '60000',
    label: 'Stuck sweep interval (ms)',
    description:
      'How often, at most, the engine re-advances its open instances to repair any that stopped without finishing, and how long it backs off while admission is full.',
    group: 'Processing',
    restarts: ['pipeline-engine'],
  },
  {
    key: 'CFG_PIPELINE_KIND_QUANTUM_MS',
    scope: 'system',
    type: 'number',
    default: '0',
    label: 'Worker backlog rotation (ms)',
    description:
      'How long a pipeline worker that serves several kinds of job stays on one before rotating to the next when work remains on both. 0 always takes the highest-priority kind. Applies to workers whose service does not set its own rotation.',
    group: 'Processing',
    restartNote: 'Read by each pipeline worker when it starts: restart the services that run one.',
  },
  {
    key: 'CFG_PIPELINE_PRUNE_INTERVAL',
    scope: 'system',
    type: 'number',
    default: '3600',
    label: 'Pipeline cleanup interval (seconds)',
    description: 'How often finished pipeline instances are pruned.',
    group: 'Processing',
    restarts: ['pipeline-pruner'],
  },

  /* Access log */
  {
    key: 'CFG_ACCESS_LOG_RETENTION_DAYS',
    scope: 'system',
    type: 'number',
    default: '365',
    label: 'Days the access log keeps sign-ins and downloads',
    description: 'How long the access log keeps its records: who signed in or out, opened a share link or downloaded what, and from where. 0 keeps them for good.',
    group: 'Access log',
    restarts: ['access-log-purger'],
  },

  /* Users and access */
  {
    key: 'CFG_DEFAULT_USER_GROUPS',
    scope: 'system',
    type: 'string',
    default: 'users',
    emptyMeans: 'no groups besides their own',
    label: 'Default groups for new users',
    description:
      'The groups a new account joins besides its own, as a comma-separated list of names. The New user form starts with them ticked, and user-create takes them unless --groups names others.',
    group: 'Users and access',
  },
  {
    key: 'CFG_DEFAULT_ACCESS_MODE',
    scope: 'system',
    type: 'mode',
    default: '0750',
    label: 'Default permissions',
    description:
      'Who may see and who may change anything created as shared: its owner, its group and everyone else, each with no access, view or edit. Everyone else is visitors who are not signed in, where they may browse, and anyone with an account outside the group. Kept as an octal mode, as in 0750.',
    group: 'Users and access',
  },
  {
    key: 'CFG_DEFAULT_ACCESS_OWNER',
    scope: 'system',
    type: 'user',
    default: '',
    emptyMeans: 'the person who creates it',
    label: 'Default owner',
    description: "Who owns anything created as shared; a private album stays its creator's. Leave empty to let whoever creates it own it.",
    group: 'Users and access',
  },
  {
    key: 'CFG_DEFAULT_ACCESS_GROUP',
    scope: 'system',
    type: 'group',
    default: '',
    emptyMeans: "the creator's primary group",
    label: 'Default group',
    description:
      'The group anything created as shared belongs to. Empty, it is the creator’s own group and nobody else sees it until it is shared; name a group, such as users, to let that group see it.',
    group: 'Users and access',
  },
  {
    key: 'CFG_GUEST_BROWSING',
    scope: 'system',
    type: 'boolean',
    default: 'false',
    label: 'Visitors may browse',
    description:
      "Whether someone who has not signed in may browse the archive as the guest, seeing what is shared with visitors, rather than being asked to sign in. Off, the guest can only sign in or open a share link, in the Web UI and through the API alike. Only on does the assistant's language model answer them. Off for a family's own archive; on for a public demo.",
    group: 'Users and access',
  },
  {
    key: 'CFG_PUBLIC_URL',
    scope: 'system',
    type: 'string',
    default: '',
    label: 'Public address',
    description:
      'The address people outside reach EiN at, such as https://ein.example.org: a share link is made with it, so one copied on the home network still opens elsewhere.',
    group: 'Users and access',
    emptyMeans: 'the address EiN is opened at',
  },
  {
    key: 'CFG_PHONE_UPLOADS',
    scope: 'system',
    type: 'string',
    default: '',
    label: "Phones' upload folder",
    description:
      "The command that answers where the photos of a phone signing in with Nextcloud's app go, called with what the phone is called. Empty leaves them in a folder of the app's own in the account's home. Archive sets its staging categories here when it is installed.",
    group: 'Users and access',
    emptyMeans: "the app's own folder in the home",
  },

  /* Search — which command does a job only one may do. A module names itself in its own
     `etc/config` (linked as /etc/config.d/<module>); a value set here wins over it. */
  {
    key: 'CFG_SEARCH_PARSER',
    scope: 'system',
    type: 'string',
    default: '',
    label: 'Search parser',
    description:
      'The command that reads what is typed into the search box as filters — people, locations, years, kinds. Empty searches the words as they are. Archive sets its parser here when it is installed.',
    group: 'Search',
    emptyMeans: 'the words as they are',
  },
  {
    key: 'CFG_COMMAND_FINDER',
    scope: 'system',
    type: 'string',
    default: '',
    label: 'Command finder',
    description:
      "The command that finds shell commands by what they are for, in the documentation's command search. Empty matches the words against command names and descriptions. The assistant sets itself here when it is installed.",
    group: 'Search',
    emptyMeans: 'a match on names and descriptions',
  },
  {
    key: 'CFG_LANGUAGE_MODEL',
    scope: 'system',
    type: 'string',
    default: '',
    label: 'Language model command',
    description:
      "The command that asks a language model, for reading what a person writes as they write it — the search box's parser reads people, locations and words with it. Empty asks no model. The assistant sets itself here when it is installed.",
    group: 'Search',
    emptyMeans: 'no model',
  },
  {
    key: 'CFG_TEXT_EMBEDDER',
    scope: 'system',
    type: 'string',
    default: '',
    label: 'Text embedder',
    description:
      'The command that turns texts into vectors, for finding by meaning — the command finder ranks commands with it. Empty finds by words alone. The media service sets itself here when it is installed.',
    group: 'Search',
    emptyMeans: 'by words alone',
  },
  {
    key: 'CFG_PAGE_STREAMER',
    scope: 'system',
    type: 'string',
    default: '',
    label: 'Page streamer',
    description:
      "The command that renders a page of EiN as live video, which a screen near the browser — on the network of a phone that reaches EiN over the internet — plays from EiN's address. Empty offers no screen near the browser for a page. The media service sets itself here when it is installed.",
    group: 'Devices',
    emptyMeans: 'no screen near the browser',
  },
  {
    key: 'CFG_PAGE_CONTROL',
    scope: 'system',
    type: 'string',
    default: '',
    label: 'Page control',
    description:
      "The command that controls a page the page streamer renders: `press <id> <key>...` presses keys in it, `state <id>` says what it shows, `message <id> <json>` hands it a message. A screen's controls step through a slideshow with it, say what it shows and move in its video. Empty gives a page on a screen near the browser no controls. The media service sets itself here when it is installed.",
    group: 'Devices',
    emptyMeans: 'no controls for a page on a screen',
  },
  {
    key: 'CFG_FILE_STREAMER',
    scope: 'system',
    type: 'string',
    default: '',
    label: 'File streamer',
    description:
      "The command that makes a recording or video into what a screen near the browser fetches from EiN's address, run with start <path>, renew <id> and stop <id>. Empty offers a screen near the browser for pages only. The devices module sets itself here when it is installed.",
    group: 'Devices',
    emptyMeans: 'no recording or video goes to a screen near the browser',
  },

  /* Modules — where `mod search`, `mod install` and the Modules settings find the published ones. */
  {
    key: 'CFG_MODULE_SOURCES',
    scope: 'system',
    type: 'string',
    default: 'https://github.com/einhq',
    label: 'Module sources',
    description:
      "Where published modules are looked for: organisations on GitHub, Forgejo or Gitea, as their addresses separated by spaces, such as https://github.com/einhq. Each repository named module-<name> in them is a module. A module installed by name comes from the first source that has it, and a module's dependencies from its own organisation first.",
    group: 'Modules',
    emptyMeans: 'none: modules are installed by their repository address',
  },
  {
    key: 'CFG_MODULE_PRERELEASES',
    scope: 'system',
    type: 'boolean',
    default: 'false',
    label: 'Install prereleases',
    description:
      "Whether installing and updating a module takes its prereleases too, such as v0.6.0-dev.3, and not only its releases. A prerelease counts as the release it leads to when a module's dependency is checked: 0.6.0-dev.3 meets ^0.6.0. Off for an archive; on for an installation that follows a module's development.",
    group: 'Modules',
  },
  {
    key: 'CFG_MODULE_SOURCES_KEY',
    scope: 'system',
    type: 'secret',
    default: '',
    label: 'Tokens for module sources',
    description:
      'Access tokens for module sources that are not public, as host=token separated by spaces, such as forge.example:3000=… github.com=…. Each token is sent to its own host only, over https; one for a host in Hosts reached over plain http is given as http://host=….',
    group: 'Modules',
  },
  {
    key: 'CFG_MODULE_SOURCES_INSECURE',
    scope: 'system',
    type: 'string',
    default: '',
    label: 'Hosts reached over plain http',
    description:
      "Hosts whose module sources and repositories may be addressed with http:// rather than https://, as host or host:port separated by spaces, such as forge.lan:3000. Anyone on the network between EiN and such a host can read its token and change the modules' code on the way, so name one only on a network you trust. This machine (localhost, 127.0.0.1) needs no entry.",
    group: 'Modules',
    emptyMeans: 'every source over https, but on this machine',
  },

  /* The supervisor — the services beside EiN, installed and updated from Settings → Modules. */
  {
    key: 'CFG_SUPERVISOR_URL',
    scope: 'system',
    type: 'string',
    default: '',
    label: 'Supervisor',
    description:
      "The address of the supervisor beside EiN, which installs the services modules talk to — the media service, the language model, the devices sidecar, the address lookup server — when the administrator asks, and updates them and EiN itself. setup.sh sets it in an installation from GitHub's einhq.",
    group: 'Modules',
    emptyMeans: 'none: the services are installed and updated on the machine, with setup.sh',
  },
  {
    key: 'CFG_SUPERVISOR_KEY',
    scope: 'system',
    type: 'secret',
    default: '',
    label: 'Supervisor key',
    description: 'The key EiN asks the supervisor with, which setup.sh makes.',
    group: 'Modules',
  },

  /* Trash and /tmp */
  {
    key: 'CFG_TRASH_RETENTION_DAYS',
    scope: 'system',
    type: 'number',
    default: '30',
    label: 'Days in the trash',
    description: 'How long a trashed file stays restorable before it is removed for good.',
    group: 'Trash',
    restarts: ['trash-purger'],
  },
  {
    key: 'CFG_TMP_RETENTION_HOURS',
    scope: 'system',
    type: 'number',
    default: '24',
    label: 'Hours in /tmp',
    description: 'How long a file left in /tmp, such as a picture sent to search with, is kept before it is removed.',
    group: 'Storage',
    restarts: ['tmp-sweeper'],
  },
  {
    key: 'CFG_UPLOAD_SPOOL_GB',
    scope: 'system',
    type: 'number',
    default: '20',
    label: 'Unfinished uploads per account (GB)',
    description:
      'How much an account may have on its way in pieces at once: the sizes of its uploads that have begun and not yet arrived whole. An upload that would go past it waits for the ones before it, and a file larger than this cannot be uploaded.',
    group: 'Storage',
  },
  {
    key: 'CFG_UPLOAD_RESERVE_GB',
    scope: 'system',
    type: 'number',
    default: '20',
    label: 'Room uploads leave on the fast disk (GB)',
    description:
      'The pieces of an upload collect on the disk of the renditions, and the whole file is then written to that of the originals, which rests until then. An upload that would leave less than this free there, with the others under way, collects on the disk of the originals instead.',
    group: 'Storage',
  },
  {
    key: 'CFG_UPLOAD_EXPIRES_HOURS',
    scope: 'system',
    type: 'number',
    default: '24',
    label: 'Hours an upload waits for its next piece',
    description: 'How long an upload sent in pieces is kept after its last piece arrived. Past it the pieces are removed, and the upload starts again from its first byte.',
    group: 'Storage',
    restarts: ['upload-reaper'],
  },

  /* Per-user */
  {
    key: 'CFG_USER_DEFAULT_ACCESS',
    scope: 'user',
    type: 'select',
    choices: ['default', 'private', 'shared', 'everyone'],
    default: 'default',
    label: 'Who has access to what you create',
    description: 'Where anything you create as shared starts out: private, shared with its group, or with everyone who has an account. "Default" follows the system setting.',
    group: 'Access',
  },
  {
    key: 'CFG_USER_TIME_LOCALE',
    scope: 'user',
    type: 'locale',
    default: '',
    emptyMeans: "the system's date and time format",
    label: 'Date and time format',
    description:
      'How dates and times are written for you, as a locale: sv-SE writes 2026-11-09 13:26 and 9 nov. 2026, en-SE 2026-11-09, 13:26 and 9 Nov 2026, en-GB 09/11/2026, 13:26, en-US 11/9/2026, 1:26 PM. Empty follows the system setting.',
    group: 'Language',
  },
  {
    key: 'CFG_USER_MAP_CENTER',
    scope: 'user',
    type: 'position',
    default: '',
    emptyMeans: 'where the system opens maps',
    label: 'Where maps open',
    description:
      'The place a map opens on for you when it has nothing of its own to show, and how close it looks: a latitude, a longitude and a zoom from 2 (the world) to 18 (a house). Empty follows the system setting.',
    group: 'Maps',
  },
  {
    key: 'CFG_USER_MAP_STYLE',
    scope: 'user',
    type: 'string',
    default: '',
    emptyMeans: 'the first map style',
    label: 'Map style',
    description: 'The style every map shows you when it names none of its own, by its id (ui.map, ui.satellite). The Map page sets it when you pick a style there.',
    group: 'Maps',
  },
  {
    key: 'CFG_USER_MAP_LAYERS',
    scope: 'user',
    type: 'string',
    default: '',
    emptyMeans: 'the layers that start on',
    label: 'Map layers',
    description:
      "What the Map page draws for you when its address names nothing, by the layers' ids separated by commas (archive.media, archive.tracks), or none. The Map page sets it when you turn a layer on or off there.",
    group: 'Maps',
  },
  {
    key: 'HISTSIZE',
    scope: 'user',
    type: 'number',
    default: '1000',
    label: 'Shell history length',
    description: 'How many commands the terminal remembers between sessions.',
    group: 'Shell',
  },
  {
    key: 'CFG_USER_HEADER_ENTRANCE',
    scope: 'user',
    type: 'select',
    choices: ['drawn', 'falling', 'sliding', 'sweep', 'growing', 'ripple', 'puzzle', 'wave'],
    default: 'drawn',
    label: 'Header entrance',
    description:
      "How the tiles of a page's header arrive when the page opens: drawn as if by pen and filled from the left, falling into place, sliding in from the right, swept in from left to right, growing from the bottom edge, rippling out from the title, snapping in like puzzle pieces, or a wave of light across them. A device set to reduce motion never animates it.",
    group: 'Appearance',
  },
  {
    key: 'CFG_USER_HEADER_ENTRANCE_TIME',
    scope: 'user',
    type: 'number',
    default: '450',
    label: 'Header entrance time',
    description: "How many milliseconds the header's entrance takes, from the first tile starting to the last one in place. 0 shows the header as it is, without an entrance.",
    group: 'Appearance',
  },
  {
    key: 'CFG_USER_HEADER_COVER',
    scope: 'user',
    type: 'select',
    choices: ['split', 'lines'],
    default: 'split',
    label: 'Header over a cover',
    description:
      "How the tiles of a page's header meet its cover photo: split gives the left of the header to the tiles, dissolving hat by hat into the photo along a slanted edge, the photo starting where they begin to fade, with their outlines running on over it; lines lays only their outlines over the photo, fading out from the left.",
    group: 'Appearance',
  },
];
