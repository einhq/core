/** One node `find` matched, as it answers in JSON. */
export type FindEntry = {
  path: string;
  type: string;
  name: string;
  /** How many children it has: whether there is anything below it to open. */
  childCount: number;
};

/** What `mv` answers in JSON: how many sources moved, the links it re-pointed, and each source that did not move. */
export type MvAnswer = {
  ok: boolean;
  moved: number;
  /** Softlinks re-pointed at the new paths: those at a moved path or anywhere under it. */
  relinked: number;
  failed: { path: string; error: string }[];
};

/** What `path-moved` answers: the modules whose `moved-*` command ran, by its name after the dash, and what they said, a failure too. */
export type PathMovedAnswer = { ok: boolean; followed: string[]; warnings: string[] };

/** What `unzip` answers in JSON: what it wrote where, the files it left as they were, and each entry it did not expand. */
export type UnzipAnswer = {
  ok: boolean;
  /** The archive's path. */
  archive: string;
  /** The directory the entries were expanded into. */
  directory: string;
  /** Files written. */
  files: number;
  /** Directories made; those already there are not counted. */
  directories: number;
  /** Uncompressed bytes written. */
  bytes: number;
  /** Files already there at their entry's size, left as they were. */
  skipped: number;
  failed: { entry: string; error: string }[];
};

/** What `tar -x` answers in JSON: what it wrote where, the files it left as they were, and each entry or name it did not expand. */
export type TarAnswer = {
  ok: boolean;
  /** The archive's path, or `-` for stdin. */
  archive: string;
  /** The directory the entries were expanded into. */
  directory: string;
  /** Files written. */
  files: number;
  /** Directories made; those already there are not counted. */
  directories: number;
  /** Softlinks and hard links made. */
  links: number;
  /** Bytes written. */
  bytes: number;
  /** Files and links already there as the archive has them, left as they were. */
  skipped: number;
  /** Each entry not expanded, and each name given that no entry matched, with why. */
  failed: { entry: string; error: string }[];
};

/** One entry `tar -t` lists in JSON. */
export type TarListEntry = {
  path: string;
  type: 'file' | 'directory' | 'symlink' | 'hardlink' | 'other';
  /** A file's bytes; 0 for anything else. */
  size: number;
  /** Its permission bits, as a number. */
  mode: number;
  /** Its modification time, ISO 8601. */
  mtime: string;
  /** What a symlink points at, or the entry a hard link names. */
  linkname?: string;
};

/**
 * `volatile-check`: the files made from others on the volatile tier, each asked whether its bytes
 * are there.
 */
export type VolatileCheck = {
  /** Files asked about. */
  checked: number;
  /** Files whose bytes are gone or cut short, now empty nodes marked `lostAt`; with `-n` those that would be. */
  lost: number;
  /** Files marked by an earlier check whose bytes are there again: as they were. */
  back: number;
  /** Files that could not be asked about, or not marked: left as they are. */
  failed: number;
  /** False when the run was stopped, met a file that was being written, or was not due (`--if-due`). */
  complete: boolean;
  /** With `--if-due`, when the last check ended (ISO 8601), when that is why nothing was checked. */
  checkedAt?: string;
};

/**
 * `restore-check`: the files on the safe and the volatile tier compared with the nodes, which do not agree after a database
 * was restored from an earlier moment than the files are of.
 */
export type RestoreCheck = {
  /** Nodes whose content was looked for. */
  checked: number;
  /** Stored files without a node: they came later than the database, or were left without one before. */
  unowned: { files: number; bytes: number };
  /** With `--apply`, the files of `unowned` that are nodes in `folder` now. */
  adopted: number;
  /** The folder of `--to`, when files were put there. */
  folder?: string;
  /** Paths of the files whose bytes are on the other of the safe and the volatile tier than their node names, moved later than the database; with `--apply` the node names it now. */
  moved: string[];
  /** Paths of the files whose bytes are gone: deleted later than the database, or a cache that is made again when it is asked for. */
  missing: string[];
  /** Paths of the files with other bytes than their node tells of, written later than the database; with `--apply` the node tells of them now. */
  changed: string[];
  /** Paths of the files of another length than their node tells of, and no newer than it: damaged where they lie, and never recorded. */
  damaged: string[];
  /** Files that could not be asked about, adopted or recorded: left as they are. */
  failed: number;
  /** False when the run was stopped, or left a file for later that was written just now. */
  complete: boolean;
};

/** `hidden-repair`: what lies in a hidden folder without being hidden itself. */
export type HiddenRepair = {
  /** Hidden nodes that were looked in. */
  checked: number;
  /** Nodes hidden now, what files hold included; without `--apply` those that would be. */
  hidden: number;
  /** The files among them. */
  files: number;
  /** Nodes that could not be read or hidden: left as they are. */
  failed: number;
  /** False when the run was stopped. */
  complete: boolean;
};

/** `words-repair`: what lies in a folder that lists the attributes a visitor reads, without a list. */
export type WordsRepair = {
  /** Folders with a list that were looked in. */
  checked: number;
  /** Files and folders given the list now; without `--apply` those that would be. */
  kept: number;
  /** The files among them. */
  files: number;
  /** Nodes that could not be read or changed: left as they are. */
  failed: number;
  /** False when the run was stopped. */
  complete: boolean;
};

/** `comments-repair`: the comments open to whoever is not signed in where the folder they are in is not, and those on a document open to whoever has its link. */
export type CommentsRepair = {
  /** Comments looked at. */
  checked: number;
  /** Comments closed now, and the folders of those on documents; without `--apply` those that would be. */
  closed: number;
  /** Comments that could not be read or changed: left as they are. */
  failed: number;
  /** False when the run was stopped. */
  complete: boolean;
};

/** `tier-rename`: the files whose storage tier is stored under a name it had in an older release. */
export type TierRename = {
  /** Files whose tier is stored under its name now; without `--apply` those that would be. */
  renamed: number;
  /** False when the run was stopped. */
  complete: boolean;
};

/** `tier-move`: the files whose bytes were to be moved to another storage tier. */
export type TierMoved = {
  /** The tier they were to go to. */
  to: 'safe' | 'volatile' | 'db';
  /** Files that were asked for. */
  files: number;
  /** Files whose bytes are on that tier now, and were on another; with `-n` those that would be. */
  moved: number;
  /** Bytes of the files in `moved`. */
  bytes: number;
  /** Files whose bytes were in the same place already, and that say so now; with `-n` those that would. */
  recorded: number;
  /** Files that were on the tier already. */
  there: number;
  /** Files left as they are for now: being written, or their bytes are shared. */
  left: number;
  /** Files that could not be moved: left as they are. */
  failed: number;
  /** False when the run was stopped. */
  complete: boolean;
};

/**
 * `tier-repair`: the files made from others, versions and renditions, whose bytes nothing makes again
 * and that are not recorded as being on the safe tier.
 */
export type TierRepair = {
  /** Files made from others that were looked at. */
  checked: number;
  /** Files whose bytes were on the volatile tier and are on the safe tier now; without `--apply` those that would be. */
  moved: number;
  /** Bytes of the files in `moved`. */
  bytes: number;
  /** Files whose bytes were on the safe tier already, and that say so now; without `--apply` those that would. */
  recorded: number;
  /** Files whose bytes are nowhere, or that could not be moved: left as they are. */
  failed: number;
  /** False when the run was stopped, or left a file for later that was written just now. */
  complete: boolean;
};
