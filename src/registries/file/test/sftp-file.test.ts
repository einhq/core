import { assertEquals, assertRejects } from '@std/assert';
import { Client } from 'ssh2';
import { SftpConnection } from '../../../lib/ssh/mod.ts';
import { startSshTestServer } from '../../../testing/ssh-test-server.ts';
import { binaryConformanceTests } from '../../test/binary-conformance.ts';
import { SftpFileRegistry } from '../sftp-file-registry.ts';

async function setup(posixRename: boolean) {
  const root = await Deno.makeTempDir({ prefix: 'mrx-sftp-file-' });
  const server = await startSshTestServer({ root, password: 'pw', posixRename });
  const conn = new SftpConnection({
    label: 'anna@127.0.0.1',
    path: '',
    connect: async () => {
      const client = new Client();
      await client.connect({ host: '127.0.0.1', port: server.port, username: 'anna', password: 'pw', hostVerifier: () => true });
      return client;
    },
  });
  const registry = new SftpFileRegistry(conn);
  await registry.init();

  return {
    root,
    registry,
    teardown: async () => {
      await registry.dispose();
      await conn.close();
      await server.close();
      await Deno.remove(root, { recursive: true });
    },
  };
}

// ssh2 releases its cipher only once the closed socket has drained, after the test has ended.
binaryConformanceTests('SftpFileRegistry conformance', () => setup(true), { sanitize: false });
binaryConformanceTests('SftpFileRegistry conformance, a server without posix-rename', () => setup(false), { sanitize: false, inPlace: true });

Deno.test({ name: 'SftpFileRegistry: replace', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const { root, registry, teardown } = await setup(true);
  const replace = (id: string, text: string) => registry.replace(id, new TextEncoder().encode(text), {});
  const temporary = async () => (await Array.fromAsync(Deno.readDir(root))).map((entry) => entry.name).filter((name) => name.endsWith('.tmp')).sort();
  // Root writes whatever the mode
  const asRoot = Deno.uid() === 0;

  try {
    await t.step('keeps the mode, and writes through a symlink', async () => {
      await Deno.writeTextFile(`${root}/plain`, 'old');
      await Deno.chmod(`${root}/plain`, 0o640);
      await replace('/plain', 'new');
      assertEquals([await Deno.readTextFile(`${root}/plain`), (await Deno.stat(`${root}/plain`)).mode! & 0o777], ['new', 0o640]);

      await Deno.symlink('plain', `${root}/link`);
      await replace('/link', 'through the link');
      assertEquals([await Deno.readTextFile(`${root}/plain`), (await Deno.lstat(`${root}/link`)).isSymlink], ['through the link', true]);
    });

    await t.step({
      name: 'refuses a file the user may not write',
      ignore: asRoot,
      fn: async () => {
        await Deno.writeTextFile(`${root}/kept`, 'kept');
        await Deno.chmod(`${root}/kept`, 0o444);
        await assertRejects(() => replace('/kept', 'changed'));
        assertEquals(await Deno.readTextFile(`${root}/kept`), 'kept');
      },
    });

    await t.step({
      name: 'writes a file where it is in a folder that takes no new one',
      ignore: asRoot,
      fn: async () => {
        await Deno.mkdir(`${root}/closed`);
        await Deno.writeTextFile(`${root}/closed/file`, 'old');
        await Deno.chmod(`${root}/closed`, 0o555);
        await replace('/closed/file', 'new');
        assertEquals(await Deno.readTextFile(`${root}/closed/file`), 'new');
        await Deno.chmod(`${root}/closed`, 0o755);
      },
    });

    await t.step('keeps the old content while the new comes, and leaves a file removed meanwhile removed', async () => {
      let during: unknown[] = [];
      const watching = async function* () {
        yield new TextEncoder().encode('newer');
        during = [await Deno.readTextFile(`${root}/plain`), (await temporary()).length];
      };
      await registry.replace('/plain', ReadableStream.from(watching()), {});
      assertEquals([during, await Deno.readTextFile(`${root}/plain`)], [['through the link', 1], 'newer']);

      const removing = async function* () {
        yield new TextEncoder().encode('new');
        await Deno.remove(`${root}/plain`);
      };
      await assertRejects(() => registry.replace('/plain', ReadableStream.from(removing()), {}));
      await assertRejects(() => Deno.lstat(`${root}/plain`), Deno.errors.NotFound);
      assertEquals(await temporary(), []);
    });

    await t.step('removes what a stop left in the folder a day ago or longer', async () => {
      const [old, recent] = [`.${crypto.randomUUID()}.tmp`, `.${crypto.randomUUID()}.tmp`];
      const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
      await Deno.mkdir(`${root}/album`);
      for (const name of [old, recent, 'mine.tmp', 'notes']) await Deno.writeTextFile(`${root}/album/${name}`, 'cut sho');
      for (const name of [old, 'mine.tmp']) await Deno.utime(`${root}/album/${name}`, twoDaysAgo, twoDaysAgo);
      await replace('/album/notes', 'whole');
      const names = (await Array.fromAsync(Deno.readDir(`${root}/album`))).map((entry) => entry.name).sort();
      assertEquals(names, [recent, 'mine.tmp', 'notes']);
    });
  } finally {
    await teardown();
  }
});
