/** The Mounts form: options to form and back, the commands it tries a server with, and what it refuses. */
import { assertEquals, assertStringIncludes } from '@std/assert';
import {
  connectionOf,
  connectionProblem,
  folderProblem,
  foldersCommand,
  formOf,
  grantsOf,
  installKeyCommand,
  isServer,
  keyLabel,
  keysAmong,
  NEW_MOUNT,
  newKeyCommand,
  newKeyTypeFor,
  optionsOf,
  trustedOf,
  withGroup,
  withoutGroup,
} from '../mounts.ts';

const SERVER = { host: 'nas.local', port: '22', hostkey: 'SHA256:x+Y', legacy: false };

Deno.test('mount options go to the form and back, keeping those it does not show', () => {
  const saved = { host: 'nas.local', port: '2222', user: 'anna', path: '/srv/films', hostkey: 'SHA256:x+Y', read: 'family:friends', write: '', legacy: '1', nopublish: '1' };
  const form = formOf('/mnt/films', saved);
  assertEquals([form.byGroups, form.groups, form.read, form.write], [true, [], ['family', 'friends'], []]);
  assertEquals(
    optionsOf(form, trustedOf(saved)!, saved),
    'host=nas.local,port=2222,user=anna,path=/srv/films,hostkey=SHA256:x+Y,read=family:friends,legacy,nopublish',
  );
});

Deno.test('a mount that leaves the access to the server names no groups', () => {
  const saved = { host: 'nas.local', user: 'anna', readonly: '1' };
  const form = formOf('/mnt/films', saved);
  assertEquals(form.byGroups, false);
  assertEquals(optionsOf(form, SERVER, saved), 'host=nas.local,user=anna,hostkey=SHA256:x+Y,readonly');
});

Deno.test("a new mount leaves the access to the server, and groups chosen instead are named, none being the administrator's alone", () => {
  const form = { ...NEW_MOUNT, host: 'nas.local', user: 'anna' };
  assertEquals(optionsOf(form, SERVER).includes('groups'), false);
  const chosen = { ...form, byGroups: true };
  assertStringIncludes(optionsOf(chosen, SERVER), 'groups=');
  const two = { ...chosen, ...withGroup(chosen, 'family') };
  assertStringIncludes(optionsOf({ ...two, ...withGroup(two, 'friends') }, SERVER), 'groups=family:friends');
});

Deno.test('the groups a mount lets in are rows, each by what gives it most, until taken away', () => {
  const form = formOf('/mnt/films', { host: 'nas.local', groups: 'family', read: 'friends:gone:family', write: 'parents' });
  const groups = [{ groupname: 'family', gid: 2001, title: 'Family', members: 4 }, { groupname: 'friends', gid: 2002, members: 2 }, {
    groupname: 'parents',
    gid: 2003,
    members: 2,
  }];
  const rows = grantsOf(form, groups);
  assertEquals(rows.map(({ grant, from }) => [grant.title ?? grant.name, grant.level, from]), [
    ['friends', 'view', 'read'],
    ['gone (not found)', 'view', 'read'],
    ['Family', 'view', 'groups'],
    ['parents', 'edit', 'write'],
  ]);
  assertEquals(new Set(rows.map(({ grant }) => grant.id)).size, 4);
  assertEquals(grantsOf({ ...form, readonly: true }, groups).at(-1)?.grant.level, 'view');
  assertEquals(grantsOf({ ...form, ...withoutGroup(form, 'family') }, groups).map(({ grant }) => grant.name), ['friends', 'gone', 'parents']);
});

Deno.test('a server is trusted by its host and port, and a mount saved without a host key trusts none', () => {
  const form = { ...NEW_MOUNT, host: ' nas.local ', port: '', user: 'anna' };
  assertEquals(isServer(form, SERVER), true);
  assertEquals(isServer({ ...form, port: '2222' }, SERVER), false);
  assertEquals(trustedOf({ host: 'nas.local' }), undefined);
});

Deno.test('a connection that worked holds until the server, account or key is another', () => {
  const form = { ...NEW_MOUNT, host: 'nas.local', user: 'anna', key: '/home/admin/.ssh/mounts' };
  assertEquals(connectionOf({ ...form, path: '/srv', point: '/mnt/films', port: '' }), connectionOf(form));
  assertEquals(connectionOf({ ...form, user: 'erik' }) === connectionOf(form), false);
  assertEquals(connectionOf({ ...form, key: '' }) === connectionOf(form), false);
});

Deno.test('folders are listed with what the mount connects with', () => {
  const form = { ...NEW_MOUNT, host: 'fe80::1', user: 'anna', key: '/home/admin/.ssh/mounts' };
  const command = foldersCommand(form, { ...SERVER, host: 'fe80::1', legacy: true }, "/srv/Anna's films");
  assertStringIncludes(command, '--legacy');
  assertStringIncludes(command, '/home/admin/.ssh/mounts');
  assertStringIncludes(command, 'anna@[fe80::1]:/srv/Anna');
});

Deno.test('the key is put on the trusted server only, with the password on stdin', () => {
  const form = { ...NEW_MOUNT, host: 'nas.local', user: 'anna', key: '/home/admin/.ssh/mounts' };
  const command = installKeyCommand(form, SERVER);
  assertStringIncludes(command, 'ssh-copy-id --password=- ');
  assertStringIncludes(command, 'SHA256:x+Y');
  assertStringIncludes(command, 'anna@nas.local');
});

Deno.test('a key is told from one of the same name in another folder', () => {
  assertEquals(keysAmong('/home/anna/.ssh', ['known_hosts', 'mounts', 'mounts.pub', 'old.pub']), ['/home/anna/.ssh/mounts']);
  assertEquals(keyLabel('/home/admin/.ssh/mounts'), 'mounts');
  assertEquals(keyLabel('/home/admin/.ssh/mounts', 'RSA'), 'mounts · RSA');
  assertEquals(keyLabel('/home/anna/.ssh/mounts', 'ED25519'), 'mounts · ED25519 · /home/anna/.ssh');
});

Deno.test('a server with only SHA-1 algorithms gets an RSA key, any other an ed25519 one', () => {
  assertEquals([newKeyTypeFor(undefined), newKeyTypeFor(SERVER), newKeyTypeFor({ ...SERVER, legacy: true })], ['ed25519', 'ed25519', 'rsa']);
  assertStringIncludes(newKeyCommand('/home/admin/.ssh/mounts', 'rsa'), '-t rsa');
});

Deno.test('what cannot be connected to or mounted is said', () => {
  const form = { ...NEW_MOUNT, point: '/mnt/films', host: 'nas.local', user: 'anna' };
  assertEquals([connectionProblem(form), folderProblem(form, [])], [undefined, undefined]);
  assertStringIncludes(connectionProblem({ ...form, host: '' })!, 'server');
  assertStringIncludes(connectionProblem({ ...form, port: '0' })!, 'port');
  assertStringIncludes(connectionProblem({ ...form, user: 'a,b' })!, 'comma');
  assertStringIncludes(folderProblem(form, ['/mnt/films'])!, 'already');
  assertStringIncludes(folderProblem({ ...form, path: '/a,b' }, [])!, 'comma');
  assertStringIncludes(folderProblem({ ...form, point: '/mnt/' }, [])!, 'mount point');
});
