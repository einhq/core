/**
 * The VFS root layout — every absolute path core and the modules agree on — and how a name becomes a
 * path segment (`slugifyName`).
 *
 * This file is the single source of truth: code imports these rather than
 * spelling a path out, and the init scripts get them as environment variables
 * (`pathEnv`).
 *
 * The layout is four regions, and the region a path belongs to is the whole
 * reason it sits where it does:
 *
 *   /archive  content — what the archive is *for*. Survives a reinstall.
 *   /home     one directory per user, theirs: staging, config, shell history.
 *   /groups   one directory per group that has a home, its members': what they share.
 *   /etc      declared configuration and the accounts. Edited by a person or by `config publish`.
 *   /var      machine-owned mutable state. Rebuildable; nothing here is authored.
 *   /usr      code and read-only payload: core's commands and files, modules, the shipped guide.
 *
 * plus `/dev` (the devices, and core's `null` and event endpoints) and `/tmp` (scratch), which
 * keep their Unix meanings.
 *
 * **Keep this file a leaf.** It must import nothing. The browser shell
 * (`src/builtin/ui`) imports it, and `#!ts` bins are staged as copies where only
 * import-map aliases resolve — hence the dedicated `@ein/paths` alias rather
 * than routing this through `@ein/client`, which drags in the whole of core.
 */

/* ---------------------------------------------------------------- /archive */

/**
 * Content. Everything under here is what someone would be upset to lose; the
 * rest of the tree is reconstructible from the code and a reimport.
 */
export const ARCHIVE_PATH = '/archive';

/** The label browse tree: `<tags>/<label>/<softlink to the labelled node>`. Core's, for `label`. */
export const TAGS_ROOT = `${ARCHIVE_PATH}/tags`;

/* ------------------------------------------------------------- /home, /etc */

/** One directory per user, which the user owns: `<HOMES_PATH>/<username>`. */
export const HOMES_PATH = '/home';

/**
 * A home's mode: its owner's, and others may pass through but list nothing. What is made in it
 * takes others' bits from it (`modeUnder`), so nothing there is shared with every account, the
 * guest or a share link until its owner grants it; passing through is what lets a grant on
 * something inside reach whoever it names.
 */
export const HOME_MODE = 0o751;

/** The home of the account `username`. */
export const homePath = (username: string): string => `${HOMES_PATH}/${username}`;

/**
 * A user's trash, relative to their home directory: `<home>/.trash/<entry>/<the trashed node>`.
 * Id-to-path resolution leaves out every path inside one, so a trashed file drops out of every
 * list until it is restored or purged.
 */
export const USER_TRASH_DIR = '.trash';

/** Whether `path` lies inside some user's trash (the trash directory itself included). */
export const isTrashPath = (path: string): boolean => {
  const prefix = `${HOMES_PATH}/`;
  if (!path.startsWith(prefix)) return false;
  const rest = path.slice(prefix.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return false;
  const inside = rest.slice(slash + 1);
  return inside === USER_TRASH_DIR || inside.startsWith(`${USER_TRASH_DIR}/`);
};

/**
 * One directory per group given a home (`group-home`): `<GROUP_HOMES_PATH>/<groupname>`, where
 * the group's members keep what they have in common.
 */
export const GROUP_HOMES_PATH = '/groups';

/**
 * A group home's mode: the group's members read and write it, nobody else sees it. What is made in
 * it keeps the group's write (`modeUnder`), so it stays the whole group's however deep it goes.
 */
export const GROUP_HOME_MODE = 0o770;

/** The home of the group `groupname`. */
export const groupHomePath = (groupname: string): string => `${GROUP_HOMES_PATH}/${groupname}`;

export const ETC_PATH = '/etc';
/**
 * The accounts, the administrator's: a `user` node per account, holding its password and the link
 * to the person it is. Its user's home is `<HOMES_PATH>/<username>`.
 */
export const USERS_PATH = `${ETC_PATH}/users`;
/** Who each deleted account was, by uid (`lib/auth/former-users.ts`): names for what they made, not accounts. */
export const FORMER_USERS_PATH = `${ETC_PATH}/former-users.yaml`;
export const GROUPS_PATH = `${ETC_PATH}/groups`;
export const SERVICES_PATH = `${ETC_PATH}/services`;
/**
 * A group's own shell setup, as `<group>` here: sourced after `/etc/bashrc` by every shell of the
 * group's members (and of an administrator, for `admin`). `mod setup` puts the PATH line of a module
 * kept to some groups in theirs instead of in `/etc/bashrc`.
 */
export const BASHRC_GROUPS_PATH = `${ETC_PATH}/bashrc.d`;
/**
 * The rendition table (`RenditionTable` in `@ein/api`): the renditions made of every picture, video
 * and recording, by role. The module that makes them ships it in its `etc/`, which `mod setup`
 * copies here once and never overwrites, so the administrator's edits stay.
 */
export const RENDITIONS_PATH = `${ETC_PATH}/renditions.yaml`;
/**
 * The groups a module is kept to, as `<module>.groups` here, one group name per line. A module
 * without one is everyone's.
 */
export const MODULE_GROUPS_PATH = `${ETC_PATH}/modules`;
/** The init-script *sources*, mounted read-write from the repo's `src/init/files`. */
export const INIT_FILES_PATH = `${ETC_PATH}/files`;
/** The symlinks `setup.sh` runs, one per `NN_*.sh` in the mode directory. */
export const INIT_PATH = `${ETC_PATH}/init`;
/** The Web UI's configuration. */
export const UI_ETC_PATH = `${ETC_PATH}/ui`;
/** `mod setup` links each module's `ui/nav.json` in here as `<name>.json`: its navigation entries. */
export const UI_NAV_D_PATH = `${UI_ETC_PATH}/nav.d`;
/** The administrator's changes to the navigation, laid over every module's. */
export const UI_NAV_PATH = `${UI_ETC_PATH}/nav.json`;
/**
 * The administrator's note to whoever opens EiN, in Markdown: its first paragraph is shown under the
 * sign-in form and under Home's header (`ui-notice`).
 */
export const UI_NOTICE_PATH = `${UI_ETC_PATH}/notice.md`;
/**
 * Changes to the navigation, relative to a home: a user's `~/.ui/nav.json`, laid over the
 * administrator's and their groups', and a group's `/groups/<group>/.ui/nav.json`, laid over the
 * administrator's for the group's members, under each member's own.
 */
export const HOME_UI_NAV_FILE = '.ui/nav.json';
/**
 * In a group's home: the navigation entries of the modules kept to the group, each linked in by
 * `mod setup` as `<name>.json` the way `UI_NAV_D_PATH` holds everyone's.
 */
export const HOME_UI_NAV_D = '.ui/nav.d';

/* -------------------------------------------------------------------- /var */

/**
 * Machine-owned mutable state. Every directory below is created eagerly at boot
 * by `00_mount.sh` rather than by whatever writes to it first, so `ls /var` reads
 * the same on a fresh instance as on one that has been running for a year.
 */
export const VAR_PATH = '/var';

export const LOGS_PATH = `${VAR_PATH}/logs`;
export const SYSTEM_LOG_PATH = `${LOGS_PATH}/system`;
export const METRICS_PATH = `${LOGS_PATH}/metrics`;
export const SESSIONS_PATH = `${VAR_PATH}/sessions`;
/** One `share-link` node per link that opens a node without signing in, named by its token's hash. */
export const LINKS_PATH = `${VAR_PATH}/links`;
export const QUEUES_PATH = `${VAR_PATH}/queues`;
export const PIPELINE_QUEUE_PATH = `${QUEUES_PATH}/pipeline-engine`;
/** The moves of nodes the `path-follower` service has yet to pass on. */
export const PATH_FOLLOWER_QUEUE_PATH = `${QUEUES_PATH}/path-follower`;
export const POOLS_PATH = `${VAR_PATH}/pools`;
export const PIPELINES_PATH = `${VAR_PATH}/pipelines`;
export const PIPELINE_DEFINITIONS_PATH = `${PIPELINES_PATH}/definitions`;
export const PIPELINE_INSTANCES_PATH = `${PIPELINES_PATH}/instances`;
/** Served by the http-server service; `mod setup` links each module's `ui/` in. */
export const WWW_PATH = `${VAR_PATH}/www`;
/**
 * Where `mod install` puts modules, one directory each, linked into `MOD_PATH` from here. Boot
 * mounts the instance's `MODULE_INSTALL_PATH` folder here, read-write, so the installs live outside
 * the store and the image: a folder of the host's keeps them across a new container.
 */
export const MOD_INSTALL_PATH = `${VAR_PATH}/lib/modules`;

/** What this installation keeps of the repairs it has run (`repairs`). */
export const REPAIRS_PATH = `${VAR_PATH}/lib/repairs.json`;
/**
 * Uploads sent in pieces collect here until their last byte arrives, one folder per account by its
 * uid; only the administrator reads it.
 */
export const UPLOAD_SPOOL_PATH = `${VAR_PATH}/spool/uploads`;

/** Created by `00_mount.sh`, in `ls /var` order. */
export const VAR_DIRS = [
  MOD_INSTALL_PATH,
  LOGS_PATH,
  PIPELINE_DEFINITIONS_PATH,
  PIPELINE_INSTANCES_PATH,
  POOLS_PATH,
  QUEUES_PATH,
  SESSIONS_PATH,
  LINKS_PATH,
  UPLOAD_SPOOL_PATH,
  WWW_PATH,
] as const;

/* -------------------------------------------------------------------- /usr */

/** Code and read-only payload. Replaced wholesale by a deploy. */
export const USR_PATH = '/usr';

export const BIN_PATH = `${USR_PATH}/bin`;
/**
 * Core's own files that are not TypeScript commands, mounted read-only from the checkout's
 * `src/builtin`: `core/` — its bash commands, services, the `/etc/bashrc` seed and the terminal
 * page — and `ui/ui/`, the browser shell as built.
 */
export const LIB_PATH = `${USR_PATH}/lib`;
/** Early boot needs this on PATH: `mkdir` & co live here before /usr/bin mounts. */
export const CORE_BIN_PATH = `${LIB_PATH}/core/bin`;
export const MOD_PATH = `${USR_PATH}/modules`;
export const DOCS_PATH = `${USR_PATH}/docs`;
/**
 * The guide: einhq.eu's documentation as the site's tree has it (`docs/` its Markdown, `assets/` the
 * screenshots and fonts it uses), mounted read-only from the host directory `DOCS_PATH` names.
 */
export const DOCS_GUIDE_PATH = `${DOCS_PATH}/guide`;

/* ------------------------------------------------------------- /dev, /tmp */

export const DEV_PATH = '/dev';
export const NULL_NODE_PATH = `${DEV_PATH}/null`;
export const EVENTS_NODE_PATH = `${DEV_PATH}/events`;
export const PIPELINE_EVENTS_NODE_PATH = `${DEV_PATH}/pipeline-events`;
/** Core's own nodes in `/dev`, whose names no device takes. */
export const DEV_RESERVED_NAMES: readonly string[] = ['null', 'events', 'pipeline-events', 'tty', 'stdin', 'stdout', 'stderr'];
/** A device: `/dev/<device>`, with its endpoints as children. */
export const devicePath = (device: string): string => `${DEV_PATH}/${device}`;
/** The child of a device that holds the key its HTTP writes carry. */
export const DEVICE_KEY_NAME = '.key';
/** The child of a phone that holds the EiN app's pairing with it. */
export const DEVICE_APP_NAME = '.app';
/** The child of a device that holds what its driver keeps secret. */
export const DEVICE_SECRET_NAME = '.secret';

export const TEMP_PATH = '/tmp';
/** Development-only: the repo's `modules/` mounted read-only for `04_modules.sh`. */
export const DEV_MODULES_PATH = `${TEMP_PATH}/dev-modules`;

/* --------------------------------------------------------------------- env */

/**
 * The path variables boot exports into the shell.
 *
 * `src/init/boot.ts` writes these as `export NAME=value` lines ahead of sourcing
 * `env.sh`. `system-test-harness.ts` builds its environment from the same call,
 * so the test instance cannot drift from the primary one.
 */
export const pathEnv = (): Record<string, string> => ({
  /**
   * `CORE_BIN_PATH` has to be on PATH from the very first command: `mkdir` and
   * friends are core's bash commands, and `/usr/bin` is a command-store mount
   * that `00_mount.sh` cannot create until it can run `mkdir`. Every shell
   * after boot inherits it; `mod setup` appends the modules' bins in
   * `/etc/bashrc`.
   */
  PATH: `${BIN_PATH}:${CORE_BIN_PATH}`,
  TMPDIR: TEMP_PATH,

  ARCHIVE_PATH,
  TAGS_PATH: TAGS_ROOT,

  HOMES_PATH,
  GROUP_HOMES_PATH,
  ETC_PATH,
  USERS_PATH,
  GROUPS_PATH,
  SERVICES_PATH,
  INIT_FILES_PATH,
  INIT_PATH,

  VAR_PATH,
  LOGS_PATH,
  SESSIONS_PATH,
  LINKS_PATH,
  QUEUES_PATH,
  PIPELINE_QUEUE_PATH,
  POOLS_PATH,
  PIPELINES_PATH,
  WWW_PATH,
  MOD_INSTALL_PATH,
  UPLOAD_SPOOL_PATH,

  USR_PATH,
  BIN_PATH,
  LIB_PATH,
  MOD_PATH,
  DOCS_PATH,

  TEMP_PATH,
  DEV_MODULES_PATH,

  /**
   * Space-separated basenames, for the init scripts to iterate rather than
   * carry their own copy of the list.
   */
  VAR_DIRS: VAR_DIRS.join(' '),
});

/**
 * The same table as `export` lines, for `09_env.sh` to write into `/etc/layout`,
 * which `/etc/bashrc` sources.
 *
 * Boot exports these into its own shell, but a shell opened later gets its
 * environment from `/etc/bashrc` alone — which is what `service start-all` and
 * a hand re-run of `setup.sh` both rely on.
 *
 * `PATH` and `TMPDIR` are deliberately left out: `mod setup` appends the module
 * bin directories to `PATH` in `/etc/bashrc`, and re-exporting it here would
 * undo them.
 */
export const pathExports = (): string =>
  Object.entries(pathEnv())
    .filter(([key]) => key !== 'PATH' && key !== 'TMPDIR')
    .map(([key, value]) => `export ${key}="${value}"`)
    .join('\n');

/**
 * A node's cover picture: a softlink child by this name, on an album, a person, a location or a device,
 * pointing at the media that stands for it. Not a member of anything it sits in. Set it with
 * `setCover` from `@ein/client`.
 */
export const COVER_LINK_NAME = 'coverPhoto';

/**
 * An album's neighbours in a series of albums: softlink children by these names, each pointing at
 * the album before or after it. Not members of the album they sit in.
 */
export const PREVIOUS_LINK_NAME = 'previous';
export const NEXT_LINK_NAME = 'next';

/** The softlink children that say something about the node they sit in, rather than file a member in it. */
export const NON_MEMBER_LINK_NAMES: readonly string[] = [COVER_LINK_NAME, PREVIOUS_LINK_NAME, NEXT_LINK_NAME];

/* ------------------------------------------------------- names as path segments */

/** The letters that do not come apart into a base letter and an accent, and those that read as another. */
const TRANSLITERATE: Record<string, string> = {
  ø: 'o',
  æ: 'ae',
  œ: 'oe',
  ß: 'ss',
  ð: 'd',
  đ: 'd',
  þ: 'th',
  ł: 'l',
};

const capitalised = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);

/**
 * `text` with its letters in ASCII where they have a counterpart there, capitals as capitals: "Åsa Öberg" is
 * "Asa Oberg", not without its first letters.
 */
export const asciiLetters = (text: string): string => {
  let out = '';
  for (const letter of text.normalize('NFC')) {
    const plain = TRANSLITERATE[letter.toLowerCase()];
    out += plain === undefined ? letter : letter === letter.toLowerCase() ? plain : capitalised(plain);
  }
  return out.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
};

/** The apostrophe before a word's short ending (`Jon's`, `don't`, `we'll`), which parts no two words. */
const ENDING_APOSTROPHE = /(?<=[a-z0-9])['’´](?=[a-z]{1,2}(?![a-z0-9]))/gi;

/** `text` as words of ASCII letters and digits, one underscore between two, or the hyphen that joins them. */
const joinedWords = (text: string): string =>
  text
    .replace(ENDING_APOSTROPHE, '')
    .replace(/[^A-Za-z0-9-]+/g, '_')
    .replace(/_*-[-_]*/g, (run) => run === '-' ? '-' : '_')
    .replace(/^[-_]+|[-_]+$/g, '');

/**
 * A name as the path segment of what bears it: `Capital_Underscore`, a double name keeping its hyphen
 * (`Åsa Öberg` -> `Asa_Oberg`, `Karl-Erik Ek` -> `Karl-Erik_Ek`). However the name is capitalised it
 * gives the same slug, unless `keepCapitals` has a word with a capital in it keep its letters as they
 * are, for names they tell apart (`Canon EOS 5D` -> `Canon_EOS_5D`). A slug gives itself. Empty when
 * the name has no letter or digit.
 */
export const slugifyName = (name: string, { keepCapitals = false }: { keepCapitals?: boolean } = {}): string =>
  joinedWords(asciiLetters(keepCapitals ? name : name.toLowerCase())).split(/([-_])/).map((word) => /[A-Z]/.test(word) ? word : capitalised(word)).join('');
