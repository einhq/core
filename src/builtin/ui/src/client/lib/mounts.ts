/** An SFTP mount's options as the Mounts form edits them, and back to what `mount` takes. */

import { homePath } from '@ein/paths';
import { baseName, parentPath } from './node-path.ts';
import { shq } from './shquote.ts';
import type { AccessGrant, AccessInfo } from '@ein/api';

export type MountForm = {
  /** The mount point. */
  point: string;
  host: string;
  port: string;
  user: string;
  /** The folder on the server. */
  path: string;
  /** The private key file in EiN; empty for the default ones. */
  key: string;
  /** Whether the groups below say who may use it, rather than the permissions on the server. */
  byGroups: boolean;
  /** The groups whose members may view it and whose admins may change it. */
  groups: string[];
  /** Groups a mount was saved with that may only view it, admins included, and that may change it whole: the form takes them away and adds none. */
  read: string[];
  write: string[];
  readonly: boolean;
};

/** Where the keys of mounts are made: a mount is the installation's, whichever administrator sets it up. */
export const KEYS_FOLDER = `${homePath('admin')}/.ssh`;

/** The private keys among the `names` in `folder`: those with their public half beside them. */
export const keysAmong = (folder: string, names: readonly string[]): string[] => names.filter((name) => names.includes(`${name}.pub`)).map((name) => `${folder}/${name}`);

/** A key's name and `type`, and its folder when it is not where the keys of mounts are made. */
export const keyLabel = (path: string, type?: string): string =>
  [baseName(path), ...(type ? [type] : []), ...(parentPath(path) === KEYS_FOLDER ? [] : [parentPath(path)])].join(' · ');

export type NewKeyType = 'ed25519' | 'rsa';

/** The type of key to make for `server`: one that has only SHA-1 algorithms knows none but RSA of those EiN makes. */
export const newKeyTypeFor = (server: TrustedServer | undefined): NewKeyType => server?.legacy ? 'rsa' : 'ed25519';

/** The command that makes a key pair without a passphrase, which nobody is there to type. */
export const newKeyCommand = (path: string, type: NewKeyType): string => `ssh-keygen -q -t ${type} -N '' -C mounts@ein -f ${shq(path)}`;

/** A server whose host key is trusted, and with it SHA-1 algorithms when it has nothing else. */
export type TrustedServer = { host: string; port: string; hostkey: string; legacy: boolean };

export const NEW_MOUNT: MountForm = {
  point: '/mnt/',
  host: '',
  port: '22',
  user: '',
  path: '',
  key: '',
  byGroups: false,
  groups: [],
  read: [],
  write: [],
  readonly: false,
};

/** The options that name groups, in the order the form lists them. */
const GROUP_OPTIONS = ['groups', 'read', 'write'] as const;

const namesIn = (groups: string | undefined): string[] => (groups ?? '').split(':').filter(Boolean);

export const formOf = (point: string, saved: Record<string, string>): MountForm => ({
  point,
  host: saved.host ?? '',
  port: saved.port ?? '22',
  user: saved.user ?? '',
  path: saved.path ?? '',
  key: saved.key ?? '',
  byGroups: GROUP_OPTIONS.some((option) => saved[option] !== undefined),
  groups: namesIn(saved.groups),
  read: namesIn(saved.read),
  write: namesIn(saved.write),
  readonly: saved.readonly === '1',
});

/** The server a saved mount trusts; undefined for one saved without its host key. */
export const trustedOf = (saved: Record<string, string>): TrustedServer | undefined =>
  saved.host && saved.hostkey ? { host: saved.host, port: saved.port ?? '22', hostkey: saved.hostkey, legacy: saved.legacy === '1' } : undefined;

const portOf = (form: MountForm): string => form.port.trim() || '22';

/** Whether `server` is the one `form` names. */
export const isServer = (form: MountForm, server: TrustedServer | undefined): server is TrustedServer =>
  server !== undefined && form.host.trim() === server.host && portOf(form) === server.port;

/** What a connection is made with; one that worked holds while this is the same. */
export const connectionOf = (form: MountForm): string => JSON.stringify([form.host.trim(), portOf(form), form.user.trim(), form.key]);

/** The command that shows which server answers at `form`'s host and port, and what it needs. */
export const scanCommand = (form: MountForm): string => `ssh-keyscan -p ${portOf(form)} ${shq(form.host.trim())}`;

/** What reaches `server` whatever `~/.ssh` says, as the mount does; `port` is the command's own flag for it. */
const reach = (server: TrustedServer, port: string): string[] => [
  '-F none',
  `${port} ${server.port}`,
  `--hostkey ${shq(server.hostkey)}`,
  ...(server.legacy ? ['--legacy'] : []),
];

/**
 * The command that lists the folders in `path` on the server, the account's home when empty. It
 * connects just as the mount would, so it also tells whether that works.
 */
export function foldersCommand(form: MountForm, server: TrustedServer, path = ''): string {
  const host = server.host.includes(':') ? `[${server.host}]` : server.host;
  return [
    'sftp-ls --dirs -B',
    ...reach(server, '-P'),
    ...(form.key ? [`-i ${shq(form.key)}`] : []),
    shq(`${form.user.trim()}@${host}:${path}`),
  ].join(' ');
}

/** Whether a failure is the server's: it is there, and lets the account in with neither key nor password given. */
export const isRefusal = (err: unknown): boolean => /@.*: Permission denied/.test(err instanceof Error ? err.message : String(err));

/** The command that puts `form`'s key on the server, for the account whose password it reads from stdin. */
export const installKeyCommand = (form: MountForm, server: TrustedServer): string =>
  ['ssh-copy-id --password=-', ...reach(server, '-p'), `-i ${shq(form.key)}`, shq(`${form.user.trim()}@${server.host}`)].join(' ');

/** The options that name the groups in `form`; with none chosen an empty `groups`, which lets in the administrator alone. */
function groupOptionsOf(form: MountForm): Record<string, string> {
  const named = GROUP_OPTIONS.filter((option) => form[option].length > 0);
  return Object.fromEntries((named.length > 0 ? named : ['groups'] as const).map((option) => [option, form[option].join(':')]));
}

/** A group a mount lets in, as a row of the access dialog, and the option it is let in by. */
type MountGrant = { grant: AccessGrant; from: typeof GROUP_OPTIONS[number] };

/** The groups `form` lets in, one row each by what gives it most; `groups` are those there are, as `access-info` lists them. */
export function grantsOf(form: MountForm, groups: AccessInfo['groups']): MountGrant[] {
  const by = new Map<string, MountGrant['from']>();
  // Writing gives more than a group's own way in, and that more than viewing.
  for (const from of ['read', 'groups', 'write'] as const) for (const name of form[from]) by.set(name, from);
  return [...by].map(([name, from], index) => {
    const group = groups.find((each) => each.groupname === name);
    return {
      from,
      grant: {
        kind: 'group',
        // One that is gone has no gid; the rows still have to be told apart.
        id: group?.gid ?? -1 - index,
        name,
        title: group ? group.title : `${name} (not found)`,
        ...(group ? { members: group.members, role: group.role } : {}),
        level: from === 'write' && !form.readonly ? 'edit' : 'view',
        source: 'acl',
      },
    };
  });
}

/** `form` with `name` let in: its members view, its admins change. */
export const withGroup = (form: MountForm, name: string): Partial<MountForm> => ({ groups: [...form.groups.filter((each) => each !== name), name] });

/** `form` with `name` no longer let in, by any option. */
export const withoutGroup = (form: MountForm, name: string): Partial<MountForm> =>
  Object.fromEntries(GROUP_OPTIONS.map((option) => [option, form[option].filter((each) => each !== name)]));

/**
 * The options `mount` takes for `form`, with `server`'s host key pinned. What the form does not
 * show of the options `saved` before, such as `nopublish`, stays.
 */
export function optionsOf(form: MountForm, server: TrustedServer, saved: Record<string, string> = {}): string {
  const {
    host: _host,
    port: _port,
    user: _user,
    path: _path,
    key: _key,
    hostkey: _hostkey,
    groups: _groups,
    read: _read,
    write: _write,
    readonly: _readonly,
    legacy: _legacy,
    ...others
  } = saved;
  const options: Record<string, string> = {
    host: server.host,
    ...(server.port !== '22' ? { port: server.port } : {}),
    ...(form.user.trim() ? { user: form.user.trim() } : {}),
    ...(form.path.trim() ? { path: form.path.trim() } : {}),
    ...(form.key ? { key: form.key } : {}),
    hostkey: server.hostkey,
    ...(form.byGroups ? groupOptionsOf(form) : {}),
    ...(form.readonly ? { readonly: '1' } : {}),
    ...(server.legacy ? { legacy: '1' } : {}),
    ...others,
  };
  return Object.entries(options).map(([key, value]) => value === '1' ? key : `${key}=${value}`).join(',');
}

const hasSeparator = (value: string): boolean => /[,=]/.test(value);

/** What keeps the connection in `form` from being tried, as a sentence. */
export function connectionProblem(form: MountForm): string | undefined {
  if (!form.host.trim()) return 'Say which server it is';
  const port = Number(portOf(form));
  if (!Number.isInteger(port) || port < 1 || port > 65535) return 'A port is a number from 1 to 65535';
  if (!form.user.trim()) return 'Say which account on the server to sign in as';
  if ([form.host, form.user, form.key].some(hasSeparator)) return 'The server, account and key cannot have a comma or an equals sign in them';
  return undefined;
}

/** What keeps the folders in `form` from being mounted, as a sentence. `taken` are the mount points there are. */
export function folderProblem(form: MountForm, taken: readonly string[]): string | undefined {
  if (hasSeparator(form.path)) return 'The folder on the server cannot have a comma or an equals sign in its path';
  const point = form.point.trim();
  if (!/^\/[^/]+(\/[^/]+)*$/.test(point) || point === '/mnt') return 'Choose a mount point, such as /mnt/films';
  if (taken.includes(point)) return `Something is mounted at ${point} already`;
  return undefined;
}
