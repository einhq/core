/**
 * App passwords, and letting an app in that asks for one:
 *
 *   app-password [--user <user>]                      the app passwords an account has
 *   app-password --new <name>                         makes one, shown this once
 *   app-password --remove <id> [--user <user>]        takes one back
 *   app-sign-in <token> [--allow <name>|--refuse]     the app that waits at /connect/<token>, and the answer to it
 *
 * Each acts for the account whose sign-in runs it; an administrator also sees and takes back
 * another account's. Nextcloud's apps open `/connect/<token>`, whose page runs `app-sign-in`.
 */

import { join } from '@std/path';
import { isAdmin } from '../../../../lib/access/mod.ts';
import type { AppPassword, AppSignIn, PhoneUploads } from '../../../../lib/api/users.ts';
import { parseArgs } from '../../../../lib/args/mod.ts';
import { appLabel, type AppPasswordEntry, listAppPasswords, mayHaveAppPasswords, newAppPassword, removeAppPassword } from '../../../../lib/auth/app-password.ts';
import { appSignIns, signInApp, type WaitingAppSignIn } from '../../../../lib/auth/app-sign-ins.ts';
import { accountNamed, accountOfUid } from '../../../../lib/auth/display-account.ts';
import { addressBucket } from '../../../../lib/auth/sign-in-throttle.ts';
import { readSettings } from '../../../../lib/config/read-settings.ts';
import { shq } from '../../../../lib/shell-quote/mod.ts';
import { type AppUploads, loginRefusal } from '../../../../vfs/types/user.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';
import { USERS_PATH } from '../../../../lib/paths.ts';

const fail = async (cmd: Command, name: string, message: string): Promise<number> => {
  await cmd.writeError(`${name}: ${message}\n`);
  return 1;
};

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

const NO_ACCOUNT = 'app passwords belong to an account: sign in as yourself, not as the administrator, the guest or a group';

const shownUploads = (uploads: AppUploads | undefined): { uploads?: PhoneUploads } => uploads ? { uploads: { path: uploads.path, label: uploads.label } } : {};

const answerOf = (username: string, { id, attrs }: AppPasswordEntry): AppPassword => ({
  id,
  username,
  label: attrs.label,
  createdAt: attrs.createdAt,
  ...(attrs.lastUsedAt !== undefined ? { lastUsedAt: attrs.lastUsedAt } : {}),
  ...(attrs.lastFrom !== undefined ? { lastFrom: attrs.lastFrom } : {}),
  ...shownUploads(attrs.uploads),
});

/** The caller's own account, when it may have app passwords. */
const ownAccount = async (cmd: Command) => mayHaveAppPasswords(cmd.access) ? await accountOfUid(cmd.sys.vfs, cmd.access.uid) : undefined;

export const appPassword = async (cmd: Command): CmdReturn => {
  const flags = parseArgs(cmd.args, { string: ['user', 'new', 'remove'] });
  const name = 'app-password';
  if (flags._.length > 0) return await fail(cmd, name, 'usage: app-password [--user <user>] [--new <name>|--remove <id>]');
  if (flags.new !== undefined && flags.remove !== undefined) return await fail(cmd, name, '--new and --remove do not go together');

  try {
    const own = await ownAccount(cmd);
    const other = flags.user !== undefined && flags.user !== own?.username;
    if (other && !isAdmin(cmd.access)) return await fail(cmd, name, "only an administrator sees another account's app passwords");
    if (other && flags.new !== undefined) return await fail(cmd, name, 'an app password is made by whoever it is for');
    const account = other ? await accountNamed(cmd.sys.vfs, flags.user!) : own;
    if (!account) return await fail(cmd, name, other ? `no such account: ${flags.user}` : NO_ACCOUNT);
    const { username } = account;
    const userPath = join(USERS_PATH, username);

    if (flags.new !== undefined) {
      const label = appLabel(flags.new);
      if (!label) return await fail(cmd, name, 'say what the app or phone is called: --new <name>');
      const { password, entry } = await newAppPassword(cmd.sys.vfs, userPath, label);
      const answer: AppPassword = { ...answerOf(username, entry), password };
      if (cmd.json) await cmd.writeJSON(answer satisfies AppPassword);
      else await cmd.writeLn(password);
      return 0;
    }

    if (flags.remove !== undefined && !await removeAppPassword(cmd.sys.vfs, userPath, flags.remove)) {
      return await fail(cmd, name, `${username} has no app password ${flags.remove}`);
    }
    const answer = (await listAppPasswords(cmd.sys.vfs, userPath)).map((entry) => answerOf(username, entry));
    if (cmd.json) await cmd.writeJSON(answer satisfies AppPassword[]);
    else if (answer.length === 0) await cmd.writeLn(`${username} has no app passwords`);
    else for (const each of answer) await cmd.writeLn(`${each.id}\t${each.label}\t${each.lastUsedAt ? new Date(each.lastUsedAt).toISOString() : 'never used'}`);
    return 0;
  } catch (error) {
    return await fail(cmd, name, errorText(error));
  }
};

appPassword.spec = {
  name: 'app-password',
  effect: 'read' as const,
  description:
    "The app passwords an account has: each signs one app or phone in over WebDAV or as Nextcloud's apps do, never to the Web UI or a shell, so none needs the account's own; made (--new), listed, or taken back (--remove)",
  args: [],
  flags: [
    { name: 'user', type: 'user' as const, description: 'another account, for an administrator' },
    { name: 'new', type: 'string' as const, writes: true, description: 'make one for the app or phone called this; the password is shown this once' },
    { name: 'remove', type: 'string' as const, writes: true, description: 'take the one with this id back, which signs the app out' },
  ],
  examples: ['app-password', "app-password --new 'FolderSync'", 'app-password --remove 01KD3Z8Q4T7M2V5X9B1C6F0GHJ'],
  returns: 'AppPassword[]',
};

/**
 * Where the photos of the phone `label` go: what the command `CFG_PHONE_UPLOADS` names answers,
 * run as whoever lets the phone in; undefined when no command is set.
 */
const uploadsFor = async (cmd: Command, label: string, names: string[]): Promise<AppUploads | undefined> => {
  // Read now rather than from this shell's environment, which outlives a settings change.
  const command = (await readSettings(cmd, cmd.access, { user: false })).CFG_PHONE_UPLOADS?.trim();
  if (!command || names.length === 0) return undefined;
  const run = await cmd.execute(`JSON_OUTPUT=1 ${command} ${shq(label)}`);
  if (run.code !== 0) throw new Error(`no folder for the phone's photos: ${command}: ${run.stderr.trim() || `exit ${run.code}`}`);
  const { path, label: called } = JSON.parse(run.stdout) as PhoneUploads;
  if (typeof path !== 'string' || !path.startsWith('/') || typeof called !== 'string') throw new Error(`no folder for the phone's photos: ${command} answered none`);
  return { path, label: called, names };
};

export const appSignIn = async (cmd: Command): CmdReturn => {
  const flags = parseArgs(cmd.args, { string: ['allow'], boolean: ['refuse'] });
  const name = 'app-sign-in';
  const token = String(flags._[0] ?? '');
  if (!token || flags._.length > 1) return await fail(cmd, name, 'usage: app-sign-in <token> [--allow <name>|--refuse]');
  if (flags.allow !== undefined && flags.refuse) return await fail(cmd, name, '--allow and --refuse do not go together');

  try {
    const account = await ownAccount(cmd);
    if (!account) return await fail(cmd, name, NO_ACCOUNT);
    const refusal = loginRefusal(account.node.attrs);
    if (refusal) return await fail(cmd, name, refusal);
    const waiting = appSignIns.find(token);
    if (!waiting) return await fail(cmd, name, 'no app waits here any more: start again in the app');
    const app = signInApp(waiting.agent);

    if (flags.refuse) appSignIns.refuse(token);
    if (flags.allow !== undefined) {
      if (app.kind === 'desktop') return await fail(cmd, name, "Nextcloud's program for computers cannot keep a folder in sync with EiN yet");
      const label = appLabel(flags.allow);
      if (!label) return await fail(cmd, name, 'say what the phone is called: --allow <name>');
      const uploads = await uploadsFor(cmd, label, app.uploadNames);
      const granted = appSignIns.allow(token, { username: account.username, uid: account.node.attrs.uid, label, ...(uploads ? { uploads } : {}) });
      if (!granted) return await fail(cmd, name, 'the app was let in already');
    }

    const answer = signInAnswer(cmd, account.username, waiting);
    if (cmd.json) await cmd.writeJSON(answer satisfies AppSignIn);
    else {await cmd.writeLn(
        flags.refuse ? `${app.name} is not let in` : answer.allowed ? `${app.name} is let in as ${account.username}` : `${app.name} asks to act as ${account.username}`,
      );}
    return 0;
  } catch (error) {
    return await fail(cmd, name, errorText(error));
  }
};

const signInAnswer = (cmd: Command, username: string, waiting: WaitingAppSignIn): AppSignIn => {
  const app = signInApp(waiting.agent);
  return {
    username,
    app: app.name,
    kind: app.kind,
    ...(waiting.from !== undefined ? { from: waiting.from } : {}),
    elsewhere: waiting.from === undefined || cmd.from === undefined || addressBucket(waiting.from) !== addressBucket(cmd.from),
    startedAt: waiting.startedAt,
    expiresAt: waiting.expiresAt,
    allowed: waiting.grant !== undefined,
    ...shownUploads(waiting.grant?.uploads),
  };
};

appSignIn.spec = {
  name: 'app-sign-in',
  effect: 'read' as const,
  description:
    "The app that waits at /connect/<token> to act as you, which is how Nextcloud's apps sign in: which it is and where it asked from; let in (--allow) or refused (--refuse)",
  args: [{ name: 'token', type: 'string' as const, description: 'the token after /connect/ in the address the app opened' }],
  flags: [
    {
      name: 'allow',
      type: 'string' as const,
      writes: true,
      description: 'let the app act as you, called this among your app passwords; a phone gets a folder of its own for its photos',
    },
    { name: 'refuse', type: 'bool' as const, writes: true, description: 'do not let it in' },
  ],
  examples: ['app-sign-in AbCdEfGhIjKlMnOpQrStUv', "app-sign-in AbCdEfGhIjKlMnOpQrStUv --allow 'Pixel 9'"],
  returns: 'AppSignIn',
};
