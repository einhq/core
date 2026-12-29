/**
 * `mount <path> sftp …`, `--save`, `mount -a` and `unmount --save`, against an
 * in-process SFTP server serving a temp directory.
 */

import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';
import { fingerprint } from '../../../../../lib/ssh/mod.ts';
import { type ShellClient, SystemTestHarness } from '../../../../../testing/mod.ts';
import { type SshTestServer, startSshTestServer } from '../../../../../testing/ssh-test-server.ts';

const harness = new SystemTestHarness({ ssh: false, boot: true });

function text(result: { data: unknown; error?: string }): string {
  return `${typeof result.data === 'string' ? result.data : JSON.stringify(result.data ?? '')}${result.error ?? ''}`;
}

Deno.test({
  name: 'mount sftp',
  sanitizeResources: false,
  sanitizeOps: false,
}, async (t) => {
  const root = await Deno.makeTempDir({ prefix: 'ein-mount-sftp-' });
  await Deno.mkdir(join(root, 'share', 'album'), { recursive: true });
  await Deno.writeTextFile(join(root, 'share', 'notes.txt'), 'a sailboat\n');
  await Deno.writeTextFile(join(root, 'share', 'album', 'a.txt'), 'a lighthouse\n');

  let server: SshTestServer | undefined;
  let admin: ShellClient | undefined;
  await harness.start();

  try {
    server = await startSshTestServer({ root });
    const port = server.port;
    const pinned = await fingerprint(server.hostKey);
    admin = await harness.createShellClient();

    // The admin's key is what the mount logs in with
    await admin.exec('ssh-keygen -q -N ""', { json: false });
    const pub = text(await admin.exec('cat /home/admin/.ssh/id_ed25519.pub', { json: false })).trim();
    await Deno.mkdir(join(root, '.ssh'));
    await Deno.writeTextFile(join(root, '.ssh', 'authorized_keys'), `${pub}\n`);
    await admin.exec('mkdir -p /mnt/nas /mnt/known /mnt/down');

    const opts = `host=127.0.0.1,port=${port},path=share`;
    const as = async (name: string, line: string) => {
      const client = await harness.createShellClient({ username: name, password: `pw-${name}` });
      try {
        return text(await client.exec(`${line} 2>&1; echo "code=$?"`, { json: false }));
      } finally {
        client.close();
      }
    };

    await t.step('an unknown host key is refused when there is no one to ask', async () => {
      const result = await admin!.exec(`mount /mnt/nas sftp "${opts}" 2>&1; echo "code=$?"`, { json: false });
      assertStringIncludes(text(result), 'Host key verification failed');
      assertStringIncludes(text(result), 'code=1');
    });

    await t.step('a pinned host key mounts the remote directory', async () => {
      const result = await admin!.exec(`mount /mnt/nas sftp "${opts},hostkey=${pinned}" 2>&1; echo "code=$?"`, { json: false });
      assertStringIncludes(text(result), 'code=0');

      assertStringIncludes(text(await admin!.exec('ls /mnt/nas', { json: false })), 'notes.txt');
      assertStringIncludes(text(await admin!.exec('cat /mnt/nas/album/a.txt', { json: false })), 'a lighthouse');

      const mounts = await admin!.execJson<{ path: string; type: string; source?: string }[]>('mount');
      const nas = mounts.find((m) => m.path === '/mnt/nas');
      assertEquals(nas?.type, 'sftp');
      assertEquals(nas?.source, 'admin@127.0.0.1:share');
    });

    await t.step('writes land on the server', async () => {
      await admin!.exec('echo "a harbour" > /mnt/nas/written.txt');
      assertEquals(await Deno.readTextFile(join(root, 'share', 'written.txt')), 'a harbour\n');

      await admin!.exec('mkdir /mnt/nas/new-album && mv /mnt/nas/written.txt /mnt/nas/new-album/');
      assertEquals(await Deno.readTextFile(join(root, 'share', 'new-album', 'written.txt')), 'a harbour\n');

      await admin!.exec('rm /mnt/nas/new-album/written.txt');
      assertEquals((await Array.fromAsync(Deno.readDir(join(root, 'share', 'new-album')))).length, 0);
    });

    await t.step('a host in known_hosts needs no pin', async () => {
      await admin!.exec(`ssh -o StrictHostKeyChecking=accept-new -p ${port} admin@127.0.0.1 hello`, { json: false });
      const result = await admin!.exec(`mount /mnt/known sftp "${opts}" 2>&1; echo "code=$?"`, { json: false });
      assertStringIncludes(text(result), 'code=0');
      assertStringIncludes(text(await admin!.exec('ls /mnt/known', { json: false })), 'notes.txt');
      await admin!.exec('unmount /mnt/known');
    });

    await t.step('--save records it, mount -a brings it back, unmount --save forgets it', async () => {
      await admin!.exec('unmount /mnt/nas');
      const saved = await admin!.exec(`mount --save /mnt/nas sftp "${opts}" 2>&1; echo "code=$?"`, { json: false });
      assertStringIncludes(text(saved), 'code=0');
      assertStringIncludes(text(await admin!.exec('cat /etc/fstab', { json: false })), `/mnt/nas sftp ${opts}`);

      await admin!.exec('unmount /mnt/nas');
      const all = await admin!.exec('mount -a 2>&1; echo "code=$?"', { json: false });
      assertStringIncludes(text(all), 'code=0');
      assertStringIncludes(text(await admin!.exec('ls /mnt/nas', { json: false })), 'notes.txt');

      await admin!.exec('unmount --save /mnt/nas');
      assert(!text(await admin!.exec('cat /etc/fstab', { json: false })).includes('/mnt/nas'));
    });

    await t.step('read and write name the groups that may use the mount, whatever the server permits', async () => {
      const share = join(root, 'share');
      await Deno.chmod(join(share, 'album'), 0o777);
      await Deno.chmod(join(share, 'album', 'a.txt'), 0o666);
      for (const [name, group] of [['rosa', 'viewers'], ['nils', 'keepers'], ['vera', '']]) {
        if (group) await admin!.exec(`group-create ${group}`);
        await admin!.exec(`user-create ${name} --groups users${group && `,${group}`} && user-passwd ${name} --new-password pw-${name}`);
      }

      assertStringIncludes(text(await admin!.exec(`mount /mnt/shared sftp "${opts},read=nobodys" 2>&1; true`, { json: false })), "there is no group 'nobodys'");
      assertStringIncludes(text(await admin!.exec('mount /mnt/shared memory read=viewers 2>&1; true', { json: false })), 'only an sftp mount');
      const made = await admin!.exec(`mount --save /mnt/shared sftp "${opts},read=viewers,write=keepers" 2>&1; echo "code=$?"`, { json: false });
      assertStringIncludes(text(made), 'code=0');

      assertStringIncludes(await as('rosa', 'cat /mnt/shared/album/a.txt'), 'a lighthouse');
      assertStringIncludes(await as('nils', 'cat /mnt/shared/album/a.txt'), 'a lighthouse');
      assert(!(await as('vera', 'cat /mnt/shared/album/a.txt')).includes('a lighthouse'));

      for (
        const line of ['rm /mnt/shared/album/a.txt', 'echo no > /mnt/shared/album/a.txt', 'echo no > /mnt/shared/album/b.txt', 'mv /mnt/shared/album/a.txt /mnt/shared/c.txt']
      ) {
        for (const name of ['rosa', 'vera']) assert(!(await as(name, line)).includes('code=0'), `${name}: ${line}`);
      }
      assertEquals(await Deno.readTextFile(join(share, 'album', 'a.txt')), 'a lighthouse\n');

      assertStringIncludes(
        await as('nils', 'mkdir /mnt/shared/album/new && echo "a buoy" > /mnt/shared/album/new/b.txt && cp /mnt/shared/notes.txt /mnt/shared/album/new/'),
        'code=0',
      );
      assertEquals(await Deno.readTextFile(join(share, 'album', 'new', 'b.txt')), 'a buoy\n');
      assertStringIncludes(await as('rosa', 'cat /mnt/shared/album/new/b.txt'), 'a buoy');

      assertStringIncludes(text(await admin!.exec('chmod 777 /mnt/shared/album 2>&1; true', { json: false })), 'set on the mount');
      assertEquals((await Deno.stat(join(share, 'album'))).mode! & 0o777, 0o777);

      // A renamed group keeps its access after the next boot, and a deleted one takes nobody else's.
      await admin!.exec('group-rename viewers guests-of-ours');
      assertStringIncludes(text(await admin!.exec('cat /etc/fstab', { json: false })), 'read=guests-of-ours,write=keepers');
      await admin!.exec('unmount /mnt/shared');
      await admin!.exec("sed -i 's/write=keepers/write=gone:keepers/' /etc/fstab");
      const again = text(await admin!.exec('mount -a 2>&1; echo "code=$?"', { json: false }));
      assertStringIncludes(again, "there is no group 'gone'");
      assertStringIncludes(again, 'code=0');
      assertStringIncludes(await as('rosa', 'cat /mnt/shared/album/a.txt'), 'a lighthouse');
      assertStringIncludes(await as('nils', 'rm /mnt/shared/album/new/b.txt'), 'code=0');
      await admin!.exec('unmount --save /mnt/shared');
    });

    await t.step('groups names those who may view the mount, and their admins change it', async () => {
      const share = join(root, 'share');
      for (const [name, role] of [['bea', '--admin'], ['olle', '']]) {
        await admin!.exec(`user-create ${name} --groups users && user-passwd ${name} --new-password pw-${name}`);
        await admin!.exec(`group-add-member ${role} keepers ${name}`);
      }
      // Made by an administrator on request, it is the administrator's all the same.
      await admin!.exec('group-add-member sudo bea');
      const bea = await harness.createShellClient({ username: 'bea', password: 'pw-bea' });
      try {
        await bea.exec('user-elevate --password=-', { stdin: 'pw-bea' });
        assertStringIncludes(
          text(
            await bea.exec(`mount --save /mnt/family sftp "${opts},hostkey=${pinned},key=/home/admin/.ssh/id_ed25519,user=admin,groups=keepers" 2>&1; echo "code=$?"`, {
              json: false,
            }),
          ),
          'code=0',
        );
      } finally {
        bea.close();
      }
      const { props } = await admin!.execJson<{ props: { uid: number; adminsWrite?: number[] } }>('stat /mnt/family/notes.txt');
      assertEquals([props.uid, props.adminsWrite?.length], [0, 1]);

      for (const name of ['bea', 'olle']) assertStringIncludes(await as(name, 'cat /mnt/family/album/a.txt'), 'a lighthouse');
      assert(!(await as('vera', 'cat /mnt/family/album/a.txt')).includes('a lighthouse'));

      assertStringIncludes(await as('bea', 'mkdir /mnt/family/trip && echo "a pier" > /mnt/family/trip/p.txt && mv /mnt/family/trip/p.txt /mnt/family/trip/q.txt'), 'code=0');
      assertEquals(await Deno.readTextFile(join(share, 'trip', 'q.txt')), 'a pier\n');
      for (const line of ['rm /mnt/family/trip/q.txt', 'echo no > /mnt/family/trip/q.txt', 'mkdir /mnt/family/trip/no']) {
        for (const name of ['olle', 'vera']) assert(!(await as(name, line)).includes('code=0'), `${name}: ${line}`);
      }
      const info = await admin!.execJson<{ grants: { name: string; level: string; admins?: number }[]; effective: { username: string; level: string }[] }>(
        'access-info /mnt/family/trip',
      );
      assertEquals(info.grants.find((grant) => grant.name === 'keepers')?.admins, 1);
      assertEquals(['bea', 'olle', 'vera'].map((name) => info.effective.find((each) => each.username === name)?.level), ['edit', 'view', undefined]);

      // The role goes no further than the mount: a copy the administrator keeps is the administrator's.
      await admin!.exec('cp -r /mnt/family/trip /home/admin/trip && chmod -R 755 /home/admin/trip');
      assertEquals((await admin!.execJson<{ props: { adminsWrite?: number[] } }>('stat /home/admin/trip')).props.adminsWrite, undefined);

      await admin!.exec('group-rename keepers wardens');
      assertStringIncludes(text(await admin!.exec('cat /etc/fstab', { json: false })), 'groups=wardens');

      assertStringIncludes(
        text(await admin!.exec(`mount --save --replace /mnt/family sftp "${opts},groups=wardens,readonly" 2>&1; echo "code=$?"`, { json: false })),
        'code=0',
      );
      assert(!(await as('bea', 'rm /mnt/family/trip/q.txt')).includes('code=0'));
      await admin!.exec('unmount --save /mnt/family');
    });

    await t.step('ssh-keyscan shows the host key to pin', async () => {
      const key = await admin!.execJson<{ fingerprint: string; type: string; legacy?: true }>(`ssh-keyscan -p ${port} 127.0.0.1`);
      assertEquals([key.fingerprint, key.type, key.legacy], [pinned, 'ED25519', undefined]);
      assertStringIncludes(text(await admin!.exec('ssh-keyscan -p 1 127.0.0.1 2>&1; true', { json: false })), 'refused');
    });

    await t.step('--replace changes a mount only when the new one connects, and --saved and --check tell of it', async () => {
      type Listed = { path: string; rw: boolean; mounted?: number; saved?: Record<string, string>; problem?: string };
      const listed = async () => (await admin!.execJson<Listed[]>('mount --saved --check')).find((m) => m.path === '/mnt/changing');
      const code = async (line: string) => text(await admin!.exec(`${line} 2>&1; echo "code=$?"`, { json: false }));

      assertStringIncludes(await code(`mount --save --replace /mnt/changing sftp "${opts},hostkey=${pinned}"`), 'code=0');
      assertEquals((await listed())?.saved?.path, 'share');

      assertStringIncludes(await code(`mount --save --replace /mnt/changing sftp "host=127.0.0.1,port=1,path=share"`), 'code=1');
      assertStringIncludes(await code('ls /mnt/changing'), 'notes.txt');
      assertEquals((await listed())?.saved?.port, String(port));

      assertStringIncludes(await code(`mount --save --replace /mnt/changing sftp "${opts},readonly"`), 'code=0');
      const changed = await listed();
      assertEquals([changed?.rw, changed?.saved?.readonly, changed?.problem], [false, '1', undefined]);

      await admin!.exec('unmount /mnt/changing');
      assertEquals([(await listed())?.mounted, (await listed())?.saved?.path], [undefined, 'share']);
      assertStringIncludes(await code('unmount --save /mnt/changing'), 'code=0');
      assertEquals(await listed(), undefined);
      assertStringIncludes(await code('unmount --save /mnt/changing'), 'code=1');
    });

    await t.step('a server with only SHA-1 algorithms takes the legacy option and an RSA key', async () => {
      const old = await startSshTestServer({ root, legacy: true });
      try {
        const oldKey = await fingerprint(old.hostKey);
        const scanned = await admin!.execJson<{ fingerprint: string; legacy?: true }>(`ssh-keyscan -p ${old.port} 127.0.0.1`);
        assertEquals([scanned.fingerprint, scanned.legacy], [oldKey, true]);
        const ls = `sftp-ls -P ${old.port} --hostkey ${oldKey}`;
        assertStringIncludes(text(await admin!.exec(`${ls} 127.0.0.1:share 2>&1; true`, { json: false })), 'No matching key exchange algorithm');
        assertStringIncludes(text(await admin!.exec(`${ls} --legacy 127.0.0.1:share 2>&1; true`, { json: false })), 'Permission denied');
        await admin!.exec("ssh-keygen -q -t rsa -N '' -f /home/admin/.ssh/old");
        await Deno.writeTextFile(join(root, '.ssh', 'authorized_keys'), text(await admin!.exec('cat /home/admin/.ssh/old.pub', { json: false })), { append: true });
        assertStringIncludes(text(await admin!.exec(`${ls} --legacy -i /home/admin/.ssh/old 127.0.0.1:share`, { json: false })), 'album/');

        const oldOpts = `host=127.0.0.1,port=${old.port},path=share,hostkey=${oldKey},key=/home/admin/.ssh/old`;
        const refused = await admin!.exec(`mount /mnt/old sftp "${oldOpts}" 2>&1; echo "code=$?"`, { json: false });
        assertStringIncludes(text(refused), 'No matching key exchange algorithm');
        assertStringIncludes(text(refused), 'code=1');

        const taken = await admin!.exec(`mount /mnt/old sftp "${oldOpts},legacy" 2>&1; echo "code=$?"`, { json: false });
        assertStringIncludes(text(taken), 'code=0');
        assertStringIncludes(text(await admin!.exec('cat /mnt/old/album/a.txt', { json: false })), 'a lighthouse');
        await admin!.exec('unmount /mnt/old');
      } finally {
        await old.close();
      }
    });

    await t.step('mount -a does not wait for a server that does not answer', async () => {
      // Nothing listens on a port that was just freed
      const listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
      const deadPort = (listener.addr as Deno.NetAddr).port;
      listener.close();

      await admin!.exec(`echo "/mnt/down sftp host=127.0.0.1,port=${deadPort},hostkey=${pinned}" > /etc/fstab`);
      const started = Date.now();
      const all = await admin!.exec('mount -a 2>&1; echo "code=$?"', { json: false });
      assertStringIncludes(text(all), 'code=0');
      assert(Date.now() - started < 30_000, 'mount -a returned promptly');

      const listing = await admin!.exec('ls /mnt/down 2>&1; echo "code=$?"', { json: false });
      assertStringIncludes(text(listing), 'refused');
      const beside = await admin!.exec('ls /mnt 2>&1; echo "code=$?"', { json: false });
      for (const each of ['down', 'nas', 'code=0']) assertStringIncludes(text(beside), each);
      await admin!.exec('unmount /mnt/down');
    });
  } finally {
    admin?.close();
    await server?.close();
    await harness.stop();
    await Deno.remove(root, { recursive: true });
  }
});
