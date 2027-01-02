/**
 * What `unzip`, `tar` and `gunzip` take out is on the disk itself before the command succeeds, so what it
 * came from may be removed; on a disk that does not take it they fail, and a run again writes it again.
 */

import { assertEquals } from '@std/assert';
import { dirname } from '@std/path';
import { ADMIN_ACCESS } from '../../../../lib/access/mod.ts';
import { inodeOf, synced, SystemTestHarness, testCommands } from '../../../../testing/mod.ts';

const isFile = (info: Deno.FileInfo): boolean => info.isFile;

Deno.test({ name: 'what is expanded is on the disk before its archive may be removed', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const root = await Deno.makeTempDir({ prefix: 'ein-expanded-' });
  const harness = new SystemTestHarness({ fileRoot: root });
  const { vfs } = await harness.start();
  const cmd = testCommands(await harness.createShellClient());

  const put = async (path: string, bytes: Uint8Array) => {
    await cmd.shouldSucceed(`mkfile '${path}'`);
    const handle = await vfs.open(ADMIN_ACCESS, path, { mode: 'w' });
    try {
      await handle.write(bytes);
    } finally {
      await handle.close();
    }
  };
  const exists = (path: string) => vfs.exists(ADMIN_ACCESS, path);
  const diskPath = async (path: string): Promise<string> => {
    const { id } = await vfs.get(ADMIN_ACCESS, path);
    return `${root}/${id.slice(-2)}/${id}`;
  };
  /** Runs `line`, and checks that it had the disk take each whole file of `paths`, and then its name. */
  const assertSyncs = async (line: string, paths: string[]) => {
    const { syncs } = await synced(() => cmd.shouldSucceed(line));
    for (const path of paths) {
      const file = await diskPath(path);
      const [inode, { size }] = [await inodeOf(file), await Deno.stat(file)];
      const at = syncs.findIndex((each) => each.inode === inode && each.size === size);
      const after = syncs.slice(at + 1).map((each) => each.inode);
      assertEquals([path, at >= 0, after.includes(await inodeOf(dirname(file)))], [path, true, true]);
    }
  };

  const trip = ['Exempelresa/dag-1/anteckningar.txt', 'Exempelresa/dag-1/karta/rutt.txt', 'lösa-blad.txt'];

  try {
    await cmd.shouldSucceed('mkdir -p /z');
    await put('/z/nested.zip', await Deno.readFile(new URL('fixtures/unzip/nested.zip', import.meta.url)));

    await t.step('unzip, tar and gunzip have the disk take each file', async () => {
      await assertSyncs('unzip -d /z/out /z/nested.zip', trip.map((path) => `/z/out/${path}`));
      await put('/z/one.tar', tarOf('brev.txt', 'Anna Andersson'));
      await assertSyncs('tar -xf /z/one.tar -C /z/tar', ['/z/tar/brev.txt']);
      await cmd.shouldSucceed('gzip /z/one.tar');
      await assertSyncs('gunzip /z/one.tar.gz', ['/z/one.tar']);
    });

    await t.step('a disk that fails keeps the archive, and a run again writes every file', async () => {
      const line = 'unzip -n -d /z/again /z/nested.zip && rm /z/nested.zip';
      await cmd.shouldSucceed('mkdir -p /z/again && mkfile /z/again/lösa-blad.txt');

      await synced(() => cmd.shouldFail(line), isFile);
      assertEquals([await exists('/z/nested.zip'), await exists(`/z/again/${trip[0]}`)], [true, false]);
      // The file that was there, empty, stays, and is not taken for a whole one
      assertEquals((await vfs.get(ADMIN_ACCESS, '/z/again/lösa-blad.txt')).attrs.sha256 ?? null, null);

      await assertSyncs(line, trip.map((path) => `/z/again/${path}`));
      assertEquals(await exists('/z/nested.zip'), false);
    });

    await t.step('gzip keeps the file when the disk fails', async () => {
      await synced(() => cmd.shouldFail('gzip /z/one.tar'), isFile);
      assertEquals([await exists('/z/one.tar'), await exists('/z/one.tar.gz')], [true, false]);
    });
  } finally {
    await harness.stop();
    await Deno.remove(root, { recursive: true });
  }
});

/** A tar archive of one file. */
function tarOf(name: string, text: string): Uint8Array<ArrayBuffer> {
  const archive = new Uint8Array(512 * 4);
  const header = `${name.padEnd(100, '\0')}0000644\0${'0000000\0'.repeat(2)}${text.length.toString(8).padStart(11, '0')}\0${'0'.repeat(11)}\0`;
  const write = (at: number, value: string) => archive.set(new TextEncoder().encode(value), at);
  write(0, `${header}        0`);
  write(257, 'ustar\x0000');
  const sum = archive.subarray(0, 512).reduce((total, byte) => total + byte, 0);
  write(148, `${sum.toString(8).padStart(6, '0')}\0 `);
  write(512, text);
  return archive;
}
