/**
 * What the user, group, label and module commands answer with, and the rule a new user's or
 * group's name follows.
 */

import type { GroupId, UserId } from './ids.ts';
import type { HeldShareLink } from './access.ts';

/** `user-list`: one account. */
export type UserEntry = {
  username: string;
  uid: UserId;
  /** The primary group: what the account's new nodes belong to, and a membership without a link. */
  gid: GroupId;
  /** The person's own name, when the account has one. */
  title?: string;
  /** An address the account may also sign in with instead of its username; no other account has it. */
  email?: string;
  description?: string;
  inactive: boolean;
  /**
   * Whether it is in the everyone group (`users`) and reads what is shared with every account; an
   * administrator takes it out with `group-remove-member users <username>`. Never the guest.
   */
  everyone: boolean;
  /** No sign-in is accepted until a password is set (`user-passwd`, or with a sign-in link, `user-invite`), which clears it. */
  mustResetPassword: boolean;
  /** Whether a password is set. Reported to an administrator only. */
  hasPassword?: boolean;
  /** The person the account is, from its `person` link; it may no longer exist. */
  personPath?: string;
  /**
   * One of the two accounts made at boot, neither of which can be deleted: the administrator
   * (`admin`), who may do anything whatever its groups, and the guest whom a visitor browses as,
   * which has no password and whose groups give it nothing.
   */
  role?: UserRole;
};

/**
 * `user-list --former`: who a deleted account was. No account: it names the uid on what it made, and
 * its username may be another account's by now.
 */
export type FormerUser = {
  uid: UserId;
  username: string;
  /** The person's own name, when the account had one. */
  title?: string;
  /** The person the account was; it may no longer exist. */
  personPath?: string;
};

export type UserRole = 'administrator' | 'guest';

/** `group-list`, `user-groups`: one group. */
export type GroupEntry = {
  groupname: string;
  gid: GroupId;
  title?: string;
  description?: string;
  /** One of the groups made at boot, none of which can be deleted. */
  role?: GroupRole;
  /**
   * `group-list --members`: the usernames linked into it, sorted; absent where the caller may not
   * list them. A user whose primary group it is belongs without a link and is not listed.
   */
  members?: string[];
  /** `group-list`: whether it has a home at `/groups/<groupname>` (`group-home`) the caller can see. */
  home?: boolean;
  /** `group-list --members`: the usernames among `members` who are its admins, sorted; absent with `members`. */
  admins?: string[];
  /**
   * `group-list --members`: whether the caller may add and remove its members and name its admins,
   * as `group-info` answers it.
   */
  mayManage?: boolean;
  /** `user-groups`: the user's standing in it. */
  membership?: MembershipRole;
  /** A feature group, not an audience: `ssh`, `sudo` or `devices`, or one a module is kept to (`mod groups`). Nothing is shared with it. */
  feature?: true;
};

/**
 * A member's standing in a group: a `member`, or an `admin`, who also edits what the group may
 * read (unless the administrator owns it) and, where the group's membership is not the
 * administrator's alone, adds and removes its members and names its admins.
 */
export type MembershipRole = 'member' | 'admin';

/** `group-info`: a group, how many belong to it, and its admins, as far as the caller may list them. */
export type GroupInfo = {
  groupname: string;
  gid: GroupId;
  title?: string;
  description?: string;
  memberCount: number;
  /** The usernames of its admins, sorted. */
  admins: string[];
  /** Whether the caller may add and remove its members: an administrator, or one of its admins where they manage it. */
  mayManage: boolean;
};

/**
 * What a group made at boot is for:
 * - `administrators` (`admin`, gid 0) is the administrator's own group, as root's is on Linux:
 *   its members may read the system tree but write none of it, and are no administrators.
 * - `guests` (`guest`) is the guest account's own group.
 * - `everyone` (`users`) holds every account that signs in, linked or not, but those an
 *   administrator takes out of it.
 * - `ssh` may use `ssh`, `scp` and `ssh-copy-id` to reach other machines.
 * - `sudo` may make a sign-in of theirs an administrator's by entering their password again.
 */
export type GroupRole = 'administrators' | 'guests' | 'everyone' | 'ssh' | 'sudo';

/** `user-create`: the new account, and the groups it was linked into, its own first. */
export type UserCreated = {
  username: string;
  uid: UserId;
  gid: GroupId;
  path: string;
  /** The home, which the account owns. */
  home: string;
  groups: string[];
};

/** `group-create`: the new group. */
export type GroupCreated = { groupname: string; gid: GroupId; path: string };

/** `group-home`: the group's home, and whether the group has one now. */
export type GroupHome = { groupname: string; gid: GroupId; path: string; home: boolean };

/** `user-update`: the attrs it wrote. */
export type UserUpdated = { username: string; updated: { name?: string; email?: string; description?: string } };

/** `group-update`: the attrs it wrote. */
export type GroupUpdated = { groupname: string; updated: { title?: string; description?: string } };

/**
 * `user-rename`: the account under its new username, how many softlinks followed, the settings and
 * the modules kept to its own group that named it, and the `renamed-*` commands, by what follows the
 * dash, that wrote the new name in what their modules keep. `warnings` is what still has the old name
 * and why, a line each: what could not be written, and what is for a person to change.
 */
export type UserRenamed = { from: string; username: string; uid: UserId; relinked: number; settings: string[]; modules: string[]; followed: string[]; warnings: string[] };

/** `group-rename`: as `user-rename`, for a group. */
export type GroupRenamed = { from: string; groupname: string; gid: GroupId; relinked: number; settings: string[]; modules: string[]; followed: string[]; warnings: string[] };

/**
 * `user-disable`, `user-enable`: whether the account is now refused sign-in; whether disabling
 * removed its home, which held nothing but directories, and whether enabling made it again.
 */
export type UserInactive = { username: string; inactive: boolean; homeRemoved?: boolean; homeMade?: boolean };

/** `hidden`: whether the shell's sign-in shows hidden nodes (`MODE_HIDDEN`). */
export type HiddenShown = { on: boolean };

/** A group a sign-in shows things as (`Access.showAs`): what it reads is only what the group may read too. */
export type ShownAsGroup = { groupname: string; gid: GroupId; title?: string };

/** `show-as --session`: the group the sign-in now shows things as, or null when it shows everything again (`--off`). */
export type SignInShownAs = { showAs: ShownAsGroup | null };

/** `user-elevate`: whether the sign-in is now an administrator's. */
export type UserElevated = { elevated: boolean };

/**
 * What a change to the session's sign-in (`--session` to `login`, `logout`, `user-elevate`, `hidden` and `show-as`) adds:
 * the one-time token `POST /__session` exchanges for the cookie of the session's new secret.
 */
export type SessionHandover = { handover?: string };

/** `login`: the account signed in, by its own name also when it was named by its e-mail address. */
export type SignedIn = { success: true; username: string } & SessionHandover;

/** `logout`. */
export type SignedOut = { ok: true } & SessionHandover;

/** `user-set-primary-group`: the account's primary group before and after. */
export type PrimaryGroupSet = { username: string; oldGid: GroupId; newGid: GroupId; primaryGroup: string };

/**
 * `group-add-member`, `group-remove-member`, `group-set-role`: the membership made, removed or
 * changed, and the user's standing in the group after it (absent once removed).
 */
export type MembershipChanged = { group: string; user: string; action: 'added' | 'removed' | 'changed'; membership?: MembershipRole };

/**
 * Why a name cannot be a new user's or group's, or undefined when it can. `user-create` and
 * `group-create` refuse by it, and a form checks a name with it as it is typed.
 *
 * A name is a path segment under `/home` or `/etc/groups` and a word in a command line: lower-case
 * letters and digits in any script, and `.`, `_` and `-`, starting with a letter or `_`. Never with
 * a digit: commands read a word that looks like a number as a uid or gid. Never with `@`, which is
 * what tells an e-mail address apart at sign-in.
 */
export const accountNameProblem = (name: string): string | undefined => {
  if (name === '') return 'a name is required';
  if (name.length > 64) return 'a name is at most 64 characters';
  if (!/^[\p{L}_]/u.test(name)) return 'a name starts with a letter or _';
  if (!/^[\p{L}_][\p{L}\p{N}._-]*$/u.test(name)) return 'a name holds only letters, digits and . _ -';
  if (name !== name.toLowerCase()) return 'a name is lower case';
  return undefined;
};

/** An e-mail address as an account keeps it: trimmed and lower case, so two spellings are one address. */
export const normalizeEmail = (email: string): string => email.trim().toLowerCase();

/** Why `email` (as `normalizeEmail` leaves it) cannot be an account's address, or undefined when it can. */
export const emailProblem = (email: string): string | undefined => {
  if (email.length > 254) return 'an e-mail address is at most 254 characters';
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) return 'an e-mail address is a name, @ and a domain';
  return undefined;
};

/** The letters and digits of `word`, lower case and without accents: `Björn` → `bjorn`. */
const nameWord = (word: string): string => word.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/**
 * The usernames to offer a new account, best first, from the person's name and e-mail address:
 * the first name (`anna`), then with the capitals of the last name (`Anna Berg-Andersson` →
 * `annaba`), then the first name with a number (`anna2`, `anna3`, …). Without a name, the part of
 * the address before `@` stands in for it. Each candidate passes `accountNameProblem`.
 */
export function* usernameCandidates(name: string, email = ''): Generator<string> {
  const words = name.trim().split(/\s+/).filter((word) => nameWord(word) !== '');
  const first = words.length > 0 ? nameWord(words[0]) : nameWord(email.split('@')[0] ?? '');
  if (accountNameProblem(first)) return;
  yield first;
  if (words.length > 1) {
    const last = words[words.length - 1];
    const capitals = last.match(/\p{Lu}/gu) ?? [last[0]];
    const initials = nameWord(capitals.join(''));
    if (initials) yield `${first}${initials}`;
  }
  for (let n = 2;; n++) yield `${first}${n}`;
}

/**
 * The first of `usernameCandidates` that `taken` does not hold, or undefined when neither the name
 * nor the address gives one. A username is taken when an account or a group already has it: the
 * new account's own group is named like it.
 */
export const suggestUsername = (name: string, email: string, taken: (username: string) => boolean): string | undefined => {
  for (const candidate of usernameCandidates(name, email)) {
    if (!taken(candidate)) return candidate;
  }
  return undefined;
};

/** `user-resolve`: the account a uid or username names. */
export type UserResolved = { username: string; uid: UserId; title?: string };

/** `group-resolve`: the group a gid or group name names. */
export type GroupResolved = { groupname: string; gid: GroupId; title?: string };

/** `group-members`: one member; a link to an account since deleted carries its name only. */
export type GroupMember = {
  username: string;
  uid?: UserId;
  title?: string;
  /** The person the account is, from its `person` link, as for `user-list`. */
  personPath?: string;
  membership: MembershipRole;
};

/** `group-members --limit`: a first page of members, and how many there are. */
export type GroupMemberPage = { members: GroupMember[]; total: number };

/** `user-delete`: the account gone, and the account that took over what it owned. */
export type UserDeleted = {
  deleted: string;
  uid: UserId;
  /** The account that now owns what the deleted one owned. */
  to: string;
  /** Nodes it owned, now `to`'s. */
  owned: number;
  /** Nodes whose ACL named it; those entries are gone. */
  acl: number;
  /** Its own group: deleted with it, or kept because someone else still belongs to it. */
  group?: { groupname: string; deleted: boolean };
};

/** `group-delete`: the group gone, and the group that took over what it owned. */
export type GroupDeleted = {
  deleted: string;
  gid: GroupId;
  /** The group that now owns what the deleted one owned. */
  to: string;
  owned: number;
  acl: number;
};

/** `user-whoami`: the signed-in account, its user node's attrs, and what the session may do. */
export type Whoami = {
  id: string;
  username: string;
  uid: UserId;
  name?: string;
  description?: string;
  /** The person this account is, when it is linked to one. */
  personPath?: string;
  inactive?: boolean;
  mustResetPassword?: boolean;
  /** A property of this session's access, not a file mode bit. */
  admin: boolean;
  /** The groups this session's access carries, by gid, as of its sign-in: what access to a node or a module is judged by. */
  gids: GroupId[];
  /** The groups among `gids` the account is an admin of, as of its sign-in: it edits what they may read, unless the administrator owns it. */
  adminGids: GroupId[];
  /** Whether the sign-in shows hidden nodes (`hidden on`), which it hides at sign-in. */
  seesHidden: boolean;
  /** Whether the sign-in is an administrator's because its account elevated it (`user-elevate`). */
  elevated: boolean;
  /** Whether the account may elevate the sign-in (`user-elevate`), being in the `sudo` group; elevated or not. */
  mayElevate: boolean;
  /**
   * The group the sign-in shows things as (`show-as --session`): it reads only what that group may
   * read too, and writes nothing but a device's controls. Absent when it shows all the account may see.
   */
  showAs?: ShownAsGroup;
  /** Whether the administrator opens the archive to the guest (`CFG_GUEST_BROWSING`); given to every caller. */
  guestBrowsing?: boolean;
  /** The address people outside reach EiN at (`CFG_PUBLIC_URL`), where links handed to others are made; absent when not set. */
  publicUrl?: string;
  /** The share link this session opened last, while it still opens something: one at most; absent when none. */
  links?: HeldShareLink[];
  [attr: string]: unknown;
};

/** `label list`: one label, and how many nodes carry it. */
export type LabelEntry = { label: string; count: number };

/** `mod list`: one installed module. */
export type ModuleEntry = {
  name: string;
  version: string | null;
  description?: string;
  /** The range of the module API it is written against; absent when it declares none. */
  coreApi?: string;
  dependencies: Record<string, string>;
  path: string;
  /** Its `bin/` commands. */
  commands: string[];
  webUis: string[];
  /** The services it registers, by the name `service-list` gives them. */
  services: string[];
  /**
   * The services beside EiN it talks to, each with the range of that service's interface it takes
   * (`mod.json` `services`, such as `ems: ^0.4.4`); absent when it names none.
   */
  serviceRanges?: Record<string, string>;
  /**
   * The services beside EiN it works without and does more with, each with what it does for the
   * module (`mod.json` `optionalServices`); absent when it names none.
   */
  optionalServices?: Record<string, string>;
  /** The paths of its browser pages (`mod.json` `ui.routes`). */
  routes: string[];
  /** Its last `mod setup` in this process; absent when it has not been set up since EiN started. */
  setup?: ModuleSetup;
  /** Where `mod install` fetched it from; absent for a module the deployment provides. */
  installed?: ModuleInstall;
  /**
   * `mod install` put it in place and there is no module in its folder now, as when the disk it is on
   * is not mounted: it has no version, commands or pages to tell of, and `setup` says what to do. Absent otherwise.
   */
  away?: true;
  /** The groups it is kept to (`mod groups`); absent when it is everyone's. */
  groups?: string[];
};

/** `mod groups <name>`: the groups a module is kept to, none when it is everyone's. */
export type ModuleGroups = { name: string; groups: string[] };

/** Where `mod install` fetched a module from, as it records it beside the module (`.install.json`). */
export type ModuleInstall = {
  /** The repository: `https://github.com/einhq/module-archive`. */
  repository: string;
  /** The branch, tag or commit it was asked for, or the default branch. */
  ref: string;
  /** The commit it is, in full. */
  commit: string;
  /** When, as an ISO time. */
  at: string;
};

/** `mod install`: what it installed or updated, dependencies first, and what it could not. */
export type ModuleInstallResult = {
  ok: boolean;
  installed: InstalledModule[];
  /** Why each argument it could not install failed, one line each. */
  failed: string[];
};

/**
 * `mod status`, and `mod install --background`: the module install running now, or else the last
 * one since EiN started; null when there has been none.
 */
export type ModuleInstallStatus = { install: ModuleInstallJob | null };

/**
 * One `mod install`, as EiN runs it apart from the session that asked for it. Anyone but the
 * administrator is told only how it stands and which modules it put in place: not what it was
 * asked, who asked, what it said, where the modules came from or why it failed.
 */
export type ModuleInstallJob = {
  id: string;
  /** What it was asked: `mod install`'s arguments; empty for anyone but the administrator. */
  args: string[];
  /** Who asked, by account name; empty for anyone but the administrator. */
  by: string;
  /** When it started, and when it finished, as ISO times. */
  startedAt: string;
  finishedAt?: string;
  state: 'running' | 'done' | 'failed';
  /** The module it is unpacking now, and how many of its files are in place. */
  unpacking?: { module: string; files: number };
  /** The last lines it said, its errors among them, in order; none for anyone but the administrator. */
  lines: { text: string; error?: boolean }[];
  /** What it came to, once it has finished; the administrator's only. */
  result?: ModuleInstallResult;
  /** The modules it put in place, once it has finished. */
  installed?: Pick<InstalledModule, 'name' | 'version' | 'updated'>[];
};

/** One module `mod install` put in place. */
export type InstalledModule = ModuleInstall & {
  name: string;
  version: string | null;
  /** Whether it replaced an installed one. */
  updated: boolean;
};

/** `mod search`: the published modules, the `module-*` repositories of each `CFG_MODULE_SOURCES` entry, and the sources that did not answer. */
export type ModuleSearch = {
  modules: PublishedModule[];
  failed: { source: string; reason: string }[];
};

/**
 * One published module, as `mod install <name>` would take it: its newest release, or when that
 * asks for a module API this core does not provide, the newest that asks for one it does; or its
 * default branch when it has none.
 */
export type PublishedModule = {
  /** The module's name: its repository's without `module-`. */
  name: string;
  /** What `mod install` takes: `https://github.com/einhq/module-archive`. */
  repository: string;
  /** The `CFG_MODULE_SOURCES` entry it was found in. */
  source: string;
  /** What its `mod.json` at that commit says it is, or else its repository's description. */
  description: string;
  /** Its default branch. */
  branch: string;
  /** The tag of the release taken, `v1.2.0`; absent when it has none and its default branch is taken. */
  release?: string;
  /** The commit taken, in full; absent when its refs could not be read. */
  commit?: string;
  /** The `mod.json`'s at that commit; absent when it has none that can be read. */
  version?: string;
  coreApi?: string;
  /** Whether this core provides the module API its `coreApi` asks for; absent when it names none. */
  compatible?: boolean;
  /** How this core stands to that range; absent when it names none. */
  core?: CoreFit;
  /** The newest release, when it asks for a module API this core does not provide and an older one is taken. */
  newest?: { release: string; version?: string; coreApi: string; core?: CoreFit };
};

/**
 * How a core stands to the module API a module asks for: it provides it, or it is too old for the
 * module, which a newer core cures, or too new, which a newer release of the module cures.
 */
export type CoreFit = 'fits' | 'too-old' | 'too-new';

/**
 * `mod outdated`: the installed modules `mod install` fetched, beside what updating each would take,
 * those whose repository did not answer, and what an update of core would leave out.
 */
export type ModuleOutdated = {
  modules: OutdatedModule[];
  failed: { name: string; reason: string }[];
  core: CoreOutdated;
};

/** Core beside its newest release, or the one asked about, and the installed modules that one's module API leaves out. */
export type CoreOutdated = {
  /** What runs: its version and the module API it provides. */
  version: string;
  api: string;
  /** The release, when it is newer than what runs, or the ref asked about, with the module API it provides. */
  latest?: { ref: string; version?: string; api: string };
  /** The installed modules whose `coreApi` excludes that module API: each stops working with the update unless it has a `fix`. */
  leaves: LeftOutModule[];
  /** Why core's releases could not be read. */
  problem?: string;
};

/** An installed module a core update leaves out of its range. */
export type LeftOutModule = {
  name: string;
  version: string | null;
  coreApi: string;
  /** How the core updated to stands to that range. */
  core: CoreFit;
  /** The module's newest release that core runs, which EiN installs as it starts. */
  fix?: { ref: string; version: string };
  /** Without a fix: a newer build that core runs, not released. */
  unreleased?: { ref: string; version: string };
  /** Why its releases could not be read. */
  problem?: string;
};

/** A build of a module and the module API it asks for. */
export type ModuleBuild = {
  /** Its release tag, or the branch. */
  ref: string;
  version?: string;
  coreApi?: string;
  /** How this core stands to that range; absent when it names none. */
  core?: CoreFit;
};

/** One installed module beside what updating it would take. */
export type OutdatedModule = {
  name: string;
  /** What is installed: its `mod.json`'s version, the ref it was asked for, and its commit. */
  version: string | null;
  ref: string;
  commit: string;
  /** What `mod install` updates it with: the repository, or for a branch or another tag, the repository at it. */
  target: string;
  /** What that takes now: the newest release this core runs, or the branch's or tag's commit, with the version its `mod.json` says. */
  latest: { ref: string; commit: string; version?: string };
  /** Whether updating moves it on: another commit and, from a release, a higher version. */
  behind: boolean;
  /** The module API the installed one asks for, when this core does not provide it, so it does not work. */
  unmet?: { coreApi: string; core: CoreFit };
  /** The newest release, or its branch's commit, when this core does not provide the module API it asks for, so it is not installed. */
  passed?: ModuleBuild;
  /** A prerelease newer than every release and than what is installed, where prereleases are not taken: a newer build, not released. */
  unreleased?: ModuleBuild;
  /**
   * For one behind: the other installed modules that have to be updated with it, by name, for every
   * range between them to hold, which `mod install` is given beside it (their `target`s). One kept to
   * groups the caller is not in is left out.
   */
  together?: string[];
  /**
   * For one behind: each range updating it leaves unmet even so, which only `--force` installs past.
   * One that involves a module kept to groups the caller is not in is said without names or versions.
   */
  held?: string[];
};

/** `mod changelog`: the commits of an installed module's repository, from what an update would install down. */
export type ModuleChangelog = {
  name: string;
  /** The repository the commits are from. */
  repository: string;
  /** What is installed: its `mod.json`'s version, the ref it was asked for, and its commit. */
  installed: { version: string | null; ref: string; commit: string };
  /** What an update installs, as `mod outdated` has it; the installed commit when nothing is newer. */
  latest: { ref: string; commit: string; version?: string };
  /** Newest first: the ones an update brings, then the installed one and those before it. */
  commits: ChangelogCommit[];
  /** Whether there are older commits than those listed. */
  more: boolean;
};

/** One commit of a module's history. */
export type ChangelogCommit = {
  commit: string;
  /** Its message's first line, and the rest. */
  subject: string;
  body: string;
  /** When it was written, as the forge says it. */
  date: string;
  /** The release tags on it: `v0.21.0`. */
  tags: string[];
  /** Whether it is the commit installed. */
  installed: boolean;
  /** Whether an update brings it: newer than the commit installed. */
  coming: boolean;
};

/** How a module's last `mod setup` went. */
export type ModuleSetup = {
  ok: boolean;
  /** Epoch ms. */
  at: number;
  /** Why it failed; empty when `ok`. */
  problems: string[];
};

/**
 * `user-invite`: the account's sign-in link while it works — the token goes after `/invite/` on
 * this site — or none.
 */
export type UserInvite = {
  username: string;
  token?: string;
  createdAt?: number;
  expiresAt?: number;
};

/**
 * `user-invite-accept`: the account a sign-in link is for, so the page can greet them by it and
 * say what they sign in with — its username, or its e-mail address when it has one — and once
 * they chose a password with it, whether this shell is now signed in as it.
 */
export type UserInviteAccepted = { username: string; title?: string; email?: string; signedIn: boolean };

/** `app-password`: one of the app passwords an account has, or, made new, the only answer that holds the password. */
export type AppPassword = {
  id: string;
  username: string;
  /** What its person calls the app or phone. */
  label: string;
  createdAt: number;
  lastUsedAt?: number;
  /** The address it was last used from. */
  lastFrom?: string;
  /** Where the phone's photo backup goes, when that is not the app's own folder. */
  uploads?: { path: string; label: string };
  /** The password itself, with `--new` alone: it is kept nowhere. */
  password?: string;
};

/**
 * `app-sign-in`: the app that waits to be let in and the address it asked from, whether that is
 * another than the caller's, who would let it in, and whether they have.
 */
export type AppSignIn = {
  username: string;
  app: string;
  kind: 'android' | 'ios' | 'desktop' | 'other';
  from?: string;
  elsewhere: boolean;
  startedAt: number;
  expiresAt: number;
  allowed: boolean;
  /** Once allowed: where the phone's photo backup goes, when that is not the app's own folder. */
  uploads?: { path: string; label: string };
};

/** What the command `CFG_PHONE_UPLOADS` names answers for a phone: the folder its photos go into and what it is called. */
export type PhoneUploads = { path: string; label: string };
