import { assert, assertEquals, assertRejects } from '@std/assert';
import { Client } from 'ssh2';
import { SftpConnection } from '../../../lib/ssh/mod.ts';
import { startSshTestServer } from '../../../testing/ssh-test-server.ts';
import { binaryConformanceTests } from '../../test/binary-conformance.ts';
import { ResourceSeekMode } from '../../types.ts';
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
    reads: server.reads,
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

Deno.test({ name: 'SftpFileRegistry: reading here and there in a file', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const KB = 1024;
  const { root, reads, registry, teardown } = await setup(true);
  const content = new Uint8Array(8 * KB * KB).map((_, i) => (i * 31 + (i >> 12)) & 0xff);
  await Deno.writeFile(`${root}/film`, content);
  const file = await registry.open('/film', {}, 'r');
  const readAt = async (offset: number, size: number) => {
    await file.seek(offset, ResourceSeekMode.Start);
    return await file.read(size);
  };
  const asked = () => reads.splice(0).reduce((sum, { length }) => sum + length, 0) / KB;

  try {
    await t.step('asks the server for little more than each place needs', async () => {
      for (const at of [0, 7000 * KB, 3000 * KB, 5000 * KB]) assertEquals(await readAt(at, 4 * KB), content.slice(at, at + 4 * KB));
      const kb = asked();
      assert(kb <= 4 * 128, `${kb} KB asked for`);
    });

    await t.step('asks once for what is read slightly out of order', async () => {
      const got = new Uint8Array(2048 * KB);
      // As a mount's kernel reads ahead: neighbours may change places.
      for (let n = 0; n < 32; n++) {
        const at = (n ^ 1) * 64 * KB;
        for (let done = 0; done < 64 * KB;) {
          const data = await readAt(1024 * KB + at + done, 64 * KB - done);
          got.set(data, at + done);
          done += data.length;
        }
      }
      assertEquals(got, content.slice(1024 * KB, 3072 * KB));
      const kb = asked();
      assert(kb <= 2048 + 1024 + 128, `${kb} KB asked for`);
    });

    await t.step('reads further ahead the longer it reads on, to the end', async () => {
      await file.seek(0, ResourceSeekMode.Start);
      const chunks: Uint8Array[] = [];
      for (let data = await file.read(256 * KB); data.length; data = await file.read(256 * KB)) chunks.push(data);
      assertEquals(chunks.reduce((sum, chunk) => sum + chunk.length, 0), content.length);
      assertEquals(chunks.every((chunk, n) => chunk[0] === content[chunks.slice(0, n).reduce((sum, c) => sum + c.length, 0)]), true);
      assertEquals(await readAt(content.length - 10, 100), content.slice(-10));
      assertEquals((await file.read(100)).length, 0);
    });

    await t.step('gives what the file has come to hold when it is read again', async () => {
      await Deno.writeFile(`${root}/film`, new Uint8Array(100).fill(7));
      assertEquals(await readAt(0, 100), new Uint8Array(100).fill(7));
      await Deno.writeFile(`${root}/film`, new Uint8Array(100).fill(8));
      assertEquals(await readAt(0, 200), new Uint8Array(100).fill(8));
    });
  } finally {
    await file.close();
    await teardown();
  }
});
