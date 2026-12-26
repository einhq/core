import { assertEquals, assertRejects } from '@std/assert';
import { binaryConformanceTests } from '../../test/binary-conformance.ts';
import type { ResourceOptions } from '../../types.ts';
import type { Content } from '../../content.ts';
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

/** Replaces the content of `id`, as a caller does who has it recorded. */
async function put(registry: DiskFileRegistry, id: string, content: Content, opts = {}): Promise<void> {
  const settle = await registry.replace(id, content, opts);
  await settle?.();
}

Deno.test('DiskFileRegistry: replace keeps the mode, follows a symlink, reaches every hard link and leaves nothing beside the file', async () => {
  const root = await Deno.makeTempDir({ prefix: 'mrx-disk-replace-' });
  const registry = new DiskFileRegistry({ rootPath: root });
  await registry.init();
  const replace = async (id: string, text: string) => await put(registry, id, new TextEncoder().encode(text), {});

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
    await assertRejects(() => put(registry, '/gone', ReadableStream.from(removing()), {}), Deno.errors.NotFound);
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
    await put(registry, 'photo01', new TextEncoder().encode('old'), {});
    let during: string[] = [];
    const watching = async function* () {
      yield new TextEncoder().encode('new');
      during = await names(folder);
    };
    await put(registry, 'photo01', ReadableStream.from(watching()), {});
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

Deno.test('DiskFileRegistry: a note of new content is there before it is in place, until it is settled', async () => {
  const root = await Deno.makeTempDir({ prefix: 'mrx-disk-noted-' });
  const registry = new DiskFileRegistry({ rootPath: root });
  await registry.init();
  const path = `${root}/01/photo01`;
  const enc = new TextEncoder();
  const notes = async () => (await Array.fromAsync(Deno.readDir(`${root}/.ein-replacing`))).map(({ name }) => name.slice(-5));
  const told = async () => {
    const next = new DiskFileRegistry({ rootPath: root });
    await next.init();
    return next.finished();
  };

  const { rename } = Deno;
  try {
    await put(registry, 'photo01', enc.encode('old'));
    assertEquals([await notes(), await told()], [[], []]);

    // By a rename, then by a copy, which the other hard link asks for
    for (const text of ['renamed', 'copied']) {
      const settle = await registry.replace('photo01', enc.encode(text), {});
      assertEquals([await Deno.readTextFile(path), await notes(), await told()], [text, ['.done'], ['photo01']]);
      await settle!();
      assertEquals([await notes(), await told()], [[], []]);
      if (text === 'renamed') await Deno.link(path, `${root}/twin`);
    }
    await Deno.remove(`${root}/twin`);

    // Content that does not get in place leaves no note
    let before: string[] = [];
    Deno.rename = async () => {
      before = await notes();
      throw new Error('input/output error');
    };
    await assertRejects(() => registry.replace('photo01', enc.encode('never'), {}), Error, 'input/output error');
    Deno.rename = rename;
    assertEquals([before.includes('.done'), await notes(), await Deno.readTextFile(path)], [true, [], 'copied']);

    // What a path holds is recorded nowhere
    await Deno.writeTextFile(`${root}/plain`, 'old');
    assertEquals([await registry.replace('/plain', enc.encode('new'), {}), await notes()], [undefined, []]);
  } finally {
    Deno.rename = rename;
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('DiskFileRegistry: a file with other hard links takes new content whole, for whoever opens it by any of its names', async () => {
  const [root, folder] = [await Deno.makeTempDir({ prefix: 'mrx-disk-linked-' }), await Deno.makeTempDir({ prefix: 'mrx-disk-album-' })];
  const registry = new DiskFileRegistry({ rootPath: root });
  const mounted = new DiskFileRegistry({ rootPath: folder, storePath: root });
  await registry.init();
  await mounted.init();
  const versions = ['a', 'b'].map((letter) => letter.repeat(8_000_000));
  const enc = new TextEncoder();

  try {
    await put(registry, 'photo01', enc.encode(versions[0]), {});
    await Deno.link(`${root}/01/photo01`, `${folder}/sea.jpg`);

    const breaking = async function* () {
      yield enc.encode('a new vers');
      await Promise.resolve();
      throw new Error('gone');
    };
    for (const [through, id] of [[registry, 'photo01'], [mounted, '/sea.jpg']] as const) {
      await assertRejects(() => put(through, id, ReadableStream.from(breaking()), {}), Error, 'gone');
      assertEquals(await Deno.readTextFile(`${root}/01/photo01`) === versions[0], true);
    }

    // Opened once the copy into it has begun, which the note of it says
    const copying = async () => {
      for (;;) {
        for await (const { name } of Deno.readDir(`${root}/.ein-replacing`)) if (name.endsWith('.to')) return;
        await new Promise((resolve) => setTimeout(resolve));
      }
    };
    for (const [n, [through, id]] of ([[registry, 'photo01'], [mounted, '/sea.jpg']] as const).entries()) {
      const version = versions[(n + 1) % 2];
      const replaced = put(registry, 'photo01', enc.encode(version), {});
      await copying();
      const { size } = await through.stat(id);
      const handle = await through.open(id, {}, 'r');
      const text = await new Response(handle.readable).text();
      await handle.close();
      assertEquals([size, text === version], [version.length, true]);
      await replaced;
    }

    // Two at the same moment, by two of its names, leave the one or the other
    await Promise.all([put(registry, 'photo01', enc.encode(versions[0]), {}), put(mounted, '/sea.jpg', enc.encode(versions[1]), {})]);
    assertEquals(versions.includes(await Deno.readTextFile(`${folder}/sea.jpg`)), true);
    assertEquals((await Deno.stat(`${root}/01/photo01`)).nlink, 2);

    assertEquals(await Array.fromAsync(Deno.readDir(`${root}/.ein-replacing`)), []);
    assertEquals((await Array.fromAsync(Deno.readDir(folder))).map((entry) => entry.name), ['sea.jpg']);
  } finally {
    await Deno.remove(root, { recursive: true });
    await Deno.remove(folder, { recursive: true });
  }
});

/** Runs `work` on a disk that takes `room` bytes more in the file at `path`, and is full after them. */
async function withRoom(path: string, room: number, work: () => Promise<void>): Promise<void> {
  const { ino } = await Deno.stat(path);
  const { write } = Deno.FsFile.prototype;
  Deno.FsFile.prototype.write = async function (bytes: Uint8Array) {
    if ((await this.stat()).ino === ino && (room -= bytes.length) < 0) throw new Error('no space left on device');
    return await write.call(this, bytes);
  };
  try {
    await work();
  } finally {
    Deno.FsFile.prototype.write = write;
  }
}

Deno.test('DiskFileRegistry: a file with other hard links keeps its content when the disk has no room for the new', async () => {
  const root = await Deno.makeTempDir({ prefix: 'mrx-disk-full-' });
  const registry = new DiskFileRegistry({ rootPath: root });
  await registry.init();
  const path = `${root}/01/photo01`;
  try {
    await put(registry, 'photo01', new TextEncoder().encode('the old content'), {});
    await Deno.link(path, `${root}/sea.jpg`);
    await Deno.utime(path, 1000, 1000);

    await withRoom(path, 600_000, async () => {
      await assertRejects(() => put(registry, 'photo01', new Uint8Array(1_000_000).fill(1), {}), Error, 'no space left');
    });
    assertEquals([await Deno.readTextFile(path), (await Deno.stat(path)).mtime], ['the old content', new Date(1_000_000)]);
    assertEquals(await Array.fromAsync(Deno.readDir(`${root}/.ein-replacing`)), []);

    // Content that is no longer than the old needs no room of its own
    await withRoom(path, 10, () => put(registry, 'photo01', new TextEncoder().encode('the new'), {}));
    assertEquals([await Deno.readTextFile(`${root}/sea.jpg`), await Array.fromAsync(Deno.readDir(`${root}/.ein-replacing`))], ['the new', []]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('DiskFileRegistry: a copy that fails once the file is emptied is finished by the next init, unless the file has other content by then', async () => {
  const [root, folder] = [await Deno.makeTempDir({ prefix: 'mrx-disk-failing-' }), await Deno.makeTempDir({ prefix: 'mrx-disk-album-' })];
  const registry = new DiskFileRegistry({ rootPath: root });
  const mounted = new DiskFileRegistry({ rootPath: folder, storePath: root });
  await registry.init();
  await mounted.init();
  const path = `${root}/01/photo01`;
  const [old, whole] = [new Uint8Array(100_000).fill(1), new Uint8Array(1_000_000).fill(2)];
  const kept = async () => (await Array.fromAsync(Deno.readDir(`${root}/.ein-replacing`))).map((entry) => entry.name.replace(/^\.[0-9a-f-]{36}/, '')).sort();
  /** Leaves a part of `whole` in the file: there is room for it, which something else has taken when it is written. */
  const fail = async () => {
    await put(registry, 'photo01', old, {});
    await withRoom(path, 1_500_000, async () => {
      await assertRejects(() => put(registry, 'photo01', whole, {}), Error, 'no space left');
    });
    assertEquals([(await Deno.stat(path)).size < whole.length, await kept()], [true, ['.tmp', '.to']]);
  };

  try {
    await put(registry, 'photo01', old, {});
    await Deno.link(path, `${folder}/sea.jpg`);

    await fail();
    // One that has no room for the rest either leaves it for the init after it
    await withRoom(path, 300_000, () => new DiskFileRegistry({ rootPath: root }).init());
    assertEquals([(await Deno.stat(path)).size < whole.length, await kept()], [true, ['.tmp', '.to']]);
    const next = new DiskFileRegistry({ rootPath: root });
    await next.init();
    assertEquals([next.finished(), await Deno.readFile(`${folder}/sea.jpg`), await kept()], [['photo01'], whole, ['.done']]);
    // Told again by each init until it is settled
    const later = new DiskFileRegistry({ rootPath: root });
    await later.init();
    assertEquals([later.finished(), await kept()], [['photo01'], ['.done']]);
    await later.settleFinished('photo01');
    assertEquals([later.finished(), await kept()], [[], []]);

    // Each of these leaves a beginning of `whole`, which is what the file is to hold
    const beginning = whole.slice(0, 1000);
    const written: [string, () => Promise<unknown>, Uint8Array][] = [
      ['replaced', () => put(registry, 'photo01', beginning, {}), beginning],
      ['replaced by its other name', () => put(mounted, '/sea.jpg', beginning, {}), beginning],
      ['emptied', async () => await (await mounted.open('/sea.jpg', {}, 'w')).close(), new Uint8Array()],
    ];
    for (const [how, write, expected] of written) {
      await fail();
      await write();
      assertEquals([how, await kept()], [how, []]);
      await new DiskFileRegistry({ rootPath: root }).init();
      assertEquals([how, await Deno.readFile(path)], [how, expected]);
    }

    await fail();
    await Deno.remove(`${folder}/sea.jpg`);
    await put(registry, 'photo01', beginning, {});
    assertEquals([await Deno.readFile(path), await kept()], [beginning, []]);

    await Deno.link(path, `${folder}/sea.jpg`);
    await fail();
    await registry.delete('photo01');
    assertEquals(await kept(), []);
  } finally {
    await Deno.remove(root, { recursive: true });
    await Deno.remove(folder, { recursive: true });
  }
});

Deno.test('DiskFileRegistry: init finishes a copy a stop cut short, and leaves a file that is whole', async () => {
  const [root, folder] = [await Deno.makeTempDir({ prefix: 'mrx-disk-stopped-' }), await Deno.makeTempDir({ prefix: 'mrx-disk-album-' })];
  const kept = `${root}/.ein-replacing`;
  await Deno.mkdir(kept);
  await Deno.mkdir(`${root}/01`);
  const whole = 'the new content, all of it';

  /** The state a stop leaves: the new content and the note of the file, relative to the folder it is in. */
  const stopped = async (note: string, content = whole) => {
    const uuid = crypto.randomUUID();
    await Deno.writeTextFile(`${kept}/.${uuid}.tmp`, content);
    await Deno.writeTextFile(`${kept}/.${uuid}.to`, note);
    return uuid;
  };
  /** The state a stop leaves while there is being made room in a file of `size` bytes. */
  const makingRoom = async (path: string, size: number, content = whole) => {
    const uuid = await stopped(JSON.stringify(path), content);
    await Deno.writeTextFile(`${kept}/.${uuid}.size`, JSON.stringify({ path, size }));
  };

  try {
    const files = {
      '01/begun01': ['the new con', whole],
      '01/emptied01': ['', whole],
      '01/done01': [whole, whole],
      '01/before01': ['the old content', 'the old content'],
      '01/later01': ['the new content, all of it, and what was written since', 'the new content, all of it, and what was written since'],
    };
    for (const [path, [found]] of Object.entries(files)) {
      await Deno.writeTextFile(`${root}/${path}`, found);
      await stopped(JSON.stringify(`../${path}`));
    }
    await Deno.writeTextFile(`${folder}/sea.jpg`, 'the new');
    await stopped(JSON.stringify(`${folder}/sea.jpg`));
    await stopped(JSON.stringify('../01/removed01'));

    await Deno.writeTextFile(`${root}/01/roomed01`, 'the old\0\0\0\0');
    await makingRoom('../01/roomed01', 7);
    await Deno.writeTextFile(`${root}/01/noroom01`, 'the old');
    await makingRoom('../01/noroom01', 7);
    // Emptied, and copied into, before its note of the size was gone
    await Deno.writeTextFile(`${root}/01/copied01`, 'the new con');
    await makingRoom('../01/copied01', 7);
    // Room made for other content in a file that holds a part
    await Deno.writeTextFile(`${root}/01/again01`, 'the new con\0\0\0\0');
    await stopped(JSON.stringify('../01/again01'));
    await makingRoom('../01/again01', 11, 'something else that is new');

    // A note cut short was made before anything was copied
    await Deno.writeTextFile(`${root}/01/unnoted01`, '');
    await stopped('"../01/unno');

    // Temporary files beside the files of a mount are removed, and nothing else a note names
    const beside = `${folder}/.${crypto.randomUUID()}.tmp`;
    await Deno.writeTextFile(beside, 'cut sho');
    await Deno.writeTextFile(`${folder}/mine.tmp`, 'mine');
    for (const path of [beside, `${folder}/mine.tmp`]) await Deno.writeTextFile(`${kept}/.${crypto.randomUUID()}.at`, JSON.stringify(path));

    const registry = new DiskFileRegistry({ rootPath: root });
    await registry.init();

    for (const [path, [, expected]] of Object.entries(files)) assertEquals([path, await Deno.readTextFile(`${root}/${path}`)], [path, expected]);
    assertEquals([await Deno.readTextFile(`${folder}/sea.jpg`), await Deno.readTextFile(`${root}/01/unnoted01`)], [whole, '']);
    const roomed = ['roomed01', 'noroom01', 'copied01', 'again01'].map((name) => Deno.readTextFile(`${root}/01/${name}`));
    assertEquals(await Promise.all(roomed), ['the old', 'the old', whole, whole]);
    assertEquals(registry.finished().sort(), ['again01', 'begun01', 'copied01', 'done01', 'emptied01']);
    assertEquals((await Array.fromAsync(Deno.readDir(kept))).map((entry) => entry.name.slice(-5)), Array(5).fill('.done'));
    for (const id of registry.finished()) await registry.settleFinished(id);
    assertEquals((await Array.fromAsync(Deno.readDir(folder))).map((entry) => entry.name).sort(), ['mine.tmp', 'sea.jpg']);
    assertEquals(await Array.fromAsync(Deno.readDir(kept)), []);
    await assertRejects(() => Deno.lstat(`${root}/01/removed01`), Deno.errors.NotFound);

    // One that may not be written now is kept for the next time. Root writes whatever the mode
    if (Deno.uid() !== 0) {
      await Deno.writeTextFile(`${root}/01/closed01`, 'the new');
      await Deno.chmod(`${root}/01/closed01`, 0o444);
      const uuid = await stopped(JSON.stringify('../01/closed01'));
      await new DiskFileRegistry({ rootPath: root }).init();
      assertEquals((await Array.fromAsync(Deno.readDir(kept))).map((entry) => entry.name).sort(), [`.${uuid}.tmp`, `.${uuid}.to`]);
      await Deno.chmod(`${root}/01/closed01`, 0o644);
      const next = new DiskFileRegistry({ rootPath: root });
      await next.init();
      await next.settleFinished('closed01');
      assertEquals([await Deno.readTextFile(`${root}/01/closed01`), await Array.fromAsync(Deno.readDir(kept))], [whole, []]);
    }
  } finally {
    await Deno.remove(root, { recursive: true });
    await Deno.remove(folder, { recursive: true });
  }
});

Deno.test('DiskFileRegistry: a mounted folder is never read for notes, which whoever may write in it could make', async () => {
  const [root, folder] = [await Deno.makeTempDir({ prefix: 'mrx-disk-store-' }), await Deno.makeTempDir({ prefix: 'mrx-disk-mounted-' })];
  const uuid = crypto.randomUUID();
  try {
    await Deno.writeTextFile(`${root}/secret`, '');
    await Deno.mkdir(`${folder}/.ein-replacing`);
    await Deno.writeTextFile(`${folder}/.ein-replacing/.${uuid}.tmp`, 'planted');
    await Deno.writeTextFile(`${folder}/.ein-replacing/.${uuid}.to`, JSON.stringify(`${root}/secret`));
    for (const storePath of [root, null]) {
      const mounted = new DiskFileRegistry({ rootPath: folder, storePath });
      await mounted.init();
      assertEquals(await Deno.readTextFile(`${root}/secret`), '');

      // Without a store to keep the content in, it is copied in all the same
      await put(mounted, '/notes', new TextEncoder().encode('old'), {});
      await Deno.link(`${folder}/notes`, `${folder}/twin`);
      await put(mounted, '/notes', new TextEncoder().encode('new'), {});
      assertEquals(await Deno.readTextFile(`${folder}/twin`), 'new');
      await Deno.remove(`${folder}/twin`);
    }
    assertEquals((await Array.fromAsync(Deno.readDir(`${folder}/.ein-replacing`))).length, 2);
  } finally {
    await Deno.remove(root, { recursive: true });
    await Deno.remove(folder, { recursive: true });
  }
});
