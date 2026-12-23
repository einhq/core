import { assertEquals, assertRejects } from '@std/assert';
import { binaryConformanceTests } from '../../test/binary-conformance.ts';
import type { ResourceOptions } from '../../types.ts';
import { DiskFileRegistry } from '../mod.ts';

binaryConformanceTests('DiskFileRegistry conformance', async () => {
  const root = await Deno.makeTempDir({ prefix: 'mrx-disk-file-' });
  const registry = new DiskFileRegistry({ rootPath: root });
  await registry.init();

  return {
    registry,
    teardown: async () => {
      await registry.dispose();
      await Deno.remove(root, { recursive: true });
    },
  };
}, { times: true });

Deno.test('DiskFileRegistry: touch keeps a frozen file read-only and gives the owner write back when lifted', async () => {
  const root = await Deno.makeTempDir({ prefix: 'mrx-disk-frozen-' });
  const registry = new DiskFileRegistry({ rootPath: root });
  await registry.init();
  const id = '01JFX7Q2M8K4T6V9B3N5R0WD1C';
  const path = `${root}/1C/${id}`;
  const mode = async (p: string) => (await Deno.lstat(p)).mode! & 0o777;

  try {
    assertEquals(await registry.touch(id, {}), true);
    await Deno.chmod(path, 0o664);

    assertEquals(await registry.touch(id, { frozen: true } as ResourceOptions), false);
    assertEquals(await mode(path), 0o444);
    // Root writes whatever the mode
    if (Deno.uid() !== 0) await assertRejects(() => Deno.open(path, { write: true }), Deno.errors.PermissionDenied);

    await registry.touch(id, {});
    assertEquals(await mode(path), 0o644);

    // A file created frozen is read-only from the start
    const frozenId = '01JFX7Q3A2P9S4D8F6G1J5K07H';
    await registry.touch(frozenId, { frozen: true } as ResourceOptions);
    assertEquals((await mode(`${root}/7H/${frozenId}`)) & 0o222, 0);

    // Bytes kept elsewhere, behind a symlink, are not changed
    const outside = `${root}/outside.jpg`;
    await Deno.writeTextFile(outside, 'old');
    await Deno.chmod(outside, 0o644);
    const linkedId = '01JG2B8E5C7X1Z3V6N9M4Q2R7H';
    await Deno.mkdir(`${root}/7H`, { recursive: true });
    await Deno.symlink(outside, `${root}/7H/${linkedId}`);
    assertEquals(await registry.touch(linkedId, { frozen: true } as ResourceOptions), false);
    assertEquals(await mode(outside), 0o644);
  } finally {
    await registry.dispose();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('DiskFileRegistry: a truncating open empties a file with content and writes into an empty one', async () => {
  const root = await Deno.makeTempDir({ prefix: 'mrx-disk-truncate-' });
  const registry = new DiskFileRegistry({ rootPath: root });
  await registry.init();
  const enc = new TextEncoder();
  const read = async (id: string) => {
    const handle = await registry.open(id, {}, 'r');
    try {
      return new TextDecoder().decode(await handle.read(1024));
    } finally {
      await handle.close();
    }
  };
  const write = async (id: string, mode: 'w' | 'w+', text: string) => {
    const handle = await registry.open(id, {}, mode);
    await handle.write(enc.encode(text));
    await handle.close();
  };

  try {
    const id = '01JFX7Q2M8K4T6V9B3N5R0WD2C';
    await registry.touch(id, {});
    await write(id, 'w', 'a lighthouse on the point');
    assertEquals(await read(id), 'a lighthouse on the point');

    await write(id, 'w+', 'a sailboat');
    assertEquals(await read(id), 'a sailboat');

    await write(id, 'w', 'oar');
    assertEquals(await read(id), 'oar');
  } finally {
    await registry.dispose();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('DiskFileRegistry: replace keeps the mode, follows a symlink, reaches every hard link and leaves nothing beside the file', async () => {
  const root = await Deno.makeTempDir({ prefix: 'mrx-disk-replace-' });
  const registry = new DiskFileRegistry({ rootPath: root });
  await registry.init();
  const replace = async (id: string, text: string) => await registry.replace(id, new TextEncoder().encode(text), {});

  try {
    await Deno.writeTextFile(`${root}/plain`, 'old');
    await Deno.chmod(`${root}/plain`, 0o640);
    await replace('/plain', 'new');
    assertEquals(await Deno.readTextFile(`${root}/plain`), 'new');
    assertEquals((await Deno.stat(`${root}/plain`)).mode! & 0o777, 0o640);

    await Deno.symlink(`${root}/plain`, `${root}/link`);
    await replace('/link', 'through the link');
    assertEquals(await Deno.readTextFile(`${root}/plain`), 'through the link');
    assertEquals((await Deno.lstat(`${root}/link`)).isSymlink, true);

    await Deno.link(`${root}/plain`, `${root}/twin`);
    await replace('/plain', 'both');
    assertEquals(await Deno.readTextFile(`${root}/twin`), 'both');

    // Root writes whatever the mode
    if (Deno.uid() !== 0) {
      await Deno.writeTextFile(`${root}/kept`, 'kept');
      await Deno.chmod(`${root}/kept`, 0o444);
      await assertRejects(() => replace('/kept', 'changed'), Deno.errors.PermissionDenied);
      assertEquals(await Deno.readTextFile(`${root}/kept`), 'kept');

      // In a folder that takes no new file, the file is written where it is
      await Deno.mkdir(`${root}/closed`);
      await Deno.writeTextFile(`${root}/closed/file`, 'old');
      await Deno.chmod(`${root}/closed`, 0o555);
      await replace('/closed/file', 'new');
      assertEquals(await Deno.readTextFile(`${root}/closed/file`), 'new');
      await Deno.chmod(`${root}/closed`, 0o755);
    }

    // Removed while its new content comes, a file stays removed
    await Deno.writeTextFile(`${root}/gone`, 'old');
    const removing = async function* () {
      yield new TextEncoder().encode('new');
      await Deno.remove(`${root}/gone`);
    };
    await assertRejects(() => registry.replace('/gone', ReadableStream.from(removing()), {}), Deno.errors.NotFound);
    await assertRejects(() => Deno.lstat(`${root}/gone`), Deno.errors.NotFound);

    const names = (await Array.fromAsync(Deno.readDir(root))).map((entry) => entry.name).filter((name) => name.endsWith('.tmp'));
    assertEquals(names, []);
  } finally {
    await registry.dispose();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('DiskFileRegistry: the content replacing a bucketed file collects in a folder of its own, which init clears of what a stop left', async () => {
  const root = await Deno.makeTempDir({ prefix: 'mrx-disk-replacing-' });
  const registry = new DiskFileRegistry({ rootPath: root });
  await registry.init();
  const folder = `${root}/.ein-replacing`;
  const names = async (path: string) => (await Array.fromAsync(Deno.readDir(path))).map((entry) => entry.name).sort();

  try {
    await registry.replace('photo01', new TextEncoder().encode('old'), {});
    let during: string[] = [];
    const watching = async function* () {
      yield new TextEncoder().encode('new');
      during = await names(folder);
    };
    await registry.replace('photo01', ReadableStream.from(watching()), {});
    assertEquals([during.length, await names(folder), await names(`${root}/01`)], [1, [], ['photo01']]);
    assertEquals(await Array.fromAsync(await registry.list()), ['photo01']);

    await Deno.writeTextFile(`${folder}/${during[0]}`, 'cut sho');
    await Deno.writeTextFile(`${folder}/notes.txt`, 'not a replacement');
    await new DiskFileRegistry({ rootPath: root }).init();
    assertEquals(await names(folder), ['notes.txt']);
  } finally {
    await registry.dispose();
    await Deno.remove(root, { recursive: true });
  }
});
