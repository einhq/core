/**
 * `replace` puts whole content in a file's place in one step, once all of it has come. `rewrite` changes a file by what it says: one change of a file at a time, each on what the one
 * before it left, the node describing the new content, and a reader never finding the file empty.
 * On the memory store, and on PostgreSQL when EIN_TEST_PG is set.
 */

import { assertEquals, assertRejects } from '@std/assert';
import { createHash } from 'node:crypto';
import type { Access } from '../../lib/access/types.ts';
import { ADMIN_ACCESS } from '../../lib/access/mod.ts';
import { RouterManager } from '../../managers/router/mod.ts';
import type { FileRegistryIf } from '../../registries/file/types.ts';
import { pgTest, pgTestContext } from '../../testing/gates.ts';
import { createPgTestVfs } from '../../testing/pg-vfs.ts';
import { createTestVfs } from '../../testing/test-vfs.ts';
import { type LocalNodeVFS, NodeAccessDeniedError, NodeFrozenError, NodeNotFoundError, NodeNotSupportedError } from '../mod.ts';

const ANNA: Access = { uid: 5100, gid: 5100, gids: [5100] };

const steps = async (t: Deno.TestContext, vfs: LocalNodeVFS): Promise<void> => {
  const make = async (name: string, text: string, props: Record<string, unknown> = {}) => {
    await vfs.create(ADMIN_ACCESS, 'file', '/', name, { props: { tier: 'db', ...props }, attrs: { name, size: 0 } });
    await vfs.rewrite(ADMIN_ACCESS, `/${name}`, () => text);
  };
  const read = async (path: string): Promise<string> => {
    const handle = await vfs.open(ADMIN_ACCESS, path, { mode: 'r' });
    try {
      return await new Response(handle.readable).text();
    } finally {
      await handle.close();
    }
  };

  await t.step('the text is replaced by the answer, and the node says its size, hash and type', async () => {
    await make('notes', 'Sow the carrots\n');
    assertEquals(await vfs.rewrite(ADMIN_ACCESS, '/notes', (text) => `${text}Water the röses\n`), true);
    const text = 'Sow the carrots\nWater the röses\n';
    assertEquals(await read('/notes'), text);
    const { attrs } = await vfs.get(ADMIN_ACCESS, '/notes');
    const bytes = new TextEncoder().encode(text);
    assertEquals([attrs.size, attrs.sha256, attrs.mimetype], [bytes.length, createHash('sha256').update(bytes).digest('hex'), 'text/plain']);
  });

  await t.step('the same text, undefined or an error writes nothing', async () => {
    const before = await vfs.get(ADMIN_ACCESS, '/notes');
    assertEquals(await vfs.rewrite(ADMIN_ACCESS, '/notes', (text) => text), false);
    assertEquals(await vfs.rewrite(ADMIN_ACCESS, '/notes', () => undefined), false);
    await assertRejects(() => vfs.rewrite(ADMIN_ACCESS, '/notes', () => Promise.reject(new Error('no such line'))), Error, 'no such line');
    assertEquals((await vfs.get(ADMIN_ACCESS, '/notes')).attrs.writtenAt, before.attrs.writtenAt);
  });

  await t.step('changes made at the same moment are all kept, and a reader meanwhile finds whole text', async () => {
    await make('list', 'start\n');
    let writing = true;
    let broken = 0;
    const reading = (async () => {
      while (writing) {
        if (!/^start\n(\d+\n)*$/.test(await read('/list'))) broken++;
        await new Promise((resolve) => setTimeout(resolve));
      }
    })();
    try {
      await Promise.all(Array.from({ length: 24 }, (_, n) =>
        vfs.rewrite(ADMIN_ACCESS, '/list', async (text) => {
          await new Promise((resolve) => setTimeout(resolve, 1));
          return `${text}${n}\n`;
        })));
    } finally {
      writing = false;
      await reading;
    }
    assertEquals(broken, 0);
    const lines = (await read('/list')).trim().split('\n').slice(1).map(Number);
    assertEquals(lines.sort((a, b) => a - b), Array.from({ length: 24 }, (_, n) => n));
  });

  await t.step('a change may write the node and what is under it', async () => {
    await vfs.rewrite(ADMIN_ACCESS, '/notes', async (text) => {
      await vfs.update(ADMIN_ACCESS, '/notes', { attrs: { label: 'garden' } });
      await vfs.create(ADMIN_ACCESS, 'directory', '/notes', 'revisions');
      return `${text}Rake\n`;
    });
    const { attrs } = await vfs.get(ADMIN_ACCESS, '/notes');
    assertEquals([attrs.label, (await read('/notes')).endsWith('Rake\n')], ['garden', true]);
  });

  await t.step('a file removed while it is changed stays removed', async () => {
    await make('gone', 'x');
    const change = async () => {
      await vfs.unlink(ADMIN_ACCESS, '/gone', '/');
      return 'changed';
    };
    await assertRejects(() => vfs.rewrite(ADMIN_ACCESS, '/gone', change), NodeNotFoundError);
    assertEquals(await vfs.exists(ADMIN_ACCESS, '/gone'), false);
  });

  await t.step('it asks for read and write access, a file that is there, and one not frozen', async () => {
    const rewrite = (access: Access, path: string) => vfs.rewrite(access, path, () => 'changed');
    await make('readable', 'x', { mode: 0o644 });
    await assertRejects(() => rewrite(ANNA, '/readable'), NodeAccessDeniedError);
    await make('writable', 'x', { uid: ANNA.uid, mode: 0o200 });
    await assertRejects(() => rewrite(ANNA, '/writable'), NodeAccessDeniedError);
    await make('both', 'x', { uid: ANNA.uid, mode: 0o600 });
    assertEquals(await rewrite(ANNA, '/both'), true);
    await assertRejects(() => rewrite(ADMIN_ACCESS, '/missing'), NodeNotFoundError);
    await vfs.create(ADMIN_ACCESS, 'directory', '/', 'folder');
    await assertRejects(() => rewrite(ADMIN_ACCESS, '/folder'), NodeNotSupportedError);
    await make('original', 'x');
    await vfs.update(ADMIN_ACCESS, '/original', { attrs: { frozen: true } });
    await assertRejects(() => rewrite(ADMIN_ACCESS, '/original'), NodeFrozenError);
    assertEquals([await read('/readable'), await read('/writable'), await read('/original')], ['x', 'x', 'x']);
  });

  await t.step('replace puts bytes or a stream in place, and the node says their size, hash and type', async () => {
    await vfs.create(ADMIN_ACCESS, 'file', '/', 'picture', { attrs: { name: 'picture', size: 0 } });
    const png = new Uint8Array(3_000_000).fill(7);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const chunks = function* () {
      for (let at = 0; at < png.length; at += 65_000) yield png.subarray(at, at + 65_000);
    };
    for (const content of [png, ReadableStream.from(chunks())]) {
      await vfs.replace(ADMIN_ACCESS, '/picture', new TextEncoder().encode('before'));
      await vfs.replace(ADMIN_ACCESS, '/picture', content);
      const { attrs } = await vfs.get(ADMIN_ACCESS, '/picture');
      assertEquals([attrs.size, attrs.sha256], [png.length, createHash('sha256').update(png).digest('hex')]);
      const handle = await vfs.open(ADMIN_ACCESS, '/picture', { mode: 'r' });
      const stored = new Uint8Array(await new Response(handle.readable).arrayBuffer());
      await handle.close();
      assertEquals(createHash('sha256').update(stored).digest('hex'), attrs.sha256);
    }
    await vfs.create(ADMIN_ACCESS, 'file', '/', 'untyped', { attrs: { name: 'untyped', size: 0 } });
    await vfs.replace(ADMIN_ACCESS, '/untyped', png);
    assertEquals((await vfs.get(ADMIN_ACCESS, '/untyped')).attrs.mimetype, 'image/png');
  });

  await t.step('until all of a replacement has come, and when it breaks off, a file is as it was', async () => {
    await make('page', 'old text');
    const { attrs: before } = await vfs.get(ADMIN_ACCESS, '/page');
    const seen: string[] = [];
    const breaking = async function* () {
      yield new TextEncoder().encode('new ');
      seen.push(await read('/page'));
      throw new Error('gone');
    };
    await assertRejects(() => vfs.replace(ADMIN_ACCESS, '/page', ReadableStream.from(breaking())), Error, 'gone');
    assertEquals([seen, await read('/page'), (await vfs.get(ADMIN_ACCESS, '/page')).attrs.sha256], [['old text'], 'old text', before.sha256]);
  });

  await t.step('replace waits for a rewrite, and a file removed meanwhile stays removed', async () => {
    let replaced: Promise<void> | undefined;
    await vfs.rewrite(ADMIN_ACCESS, '/page', async (text) => {
      replaced = vfs.replace(ADMIN_ACCESS, '/page', new TextEncoder().encode('replaced'));
      await new Promise((resolve) => setTimeout(resolve, 20));
      return `${text}, changed`;
    });
    await replaced;
    assertEquals(await read('/page'), 'replaced');
    let removed: Promise<unknown> | undefined;
    const removing = async function* () {
      yield new TextEncoder().encode('new');
      // The node goes at once; its content may wait for the replacement, so the removal is not waited for here.
      removed = vfs.unlink(ADMIN_ACCESS, '/page', '/');
      while (await vfs.exists(ADMIN_ACCESS, '/page')) await new Promise((resolve) => setTimeout(resolve, 1));
    };
    await assertRejects(() => vfs.replace(ADMIN_ACCESS, '/page', ReadableStream.from(removing())));
    await removed;
    assertEquals(await vfs.exists(ADMIN_ACCESS, '/page'), false);
  });

  await t.step('replace asks for write access alone, a file that is there, and one not frozen', async () => {
    const replace = (access: Access, path: string) => vfs.replace(access, path, new TextEncoder().encode('changed'));
    await assertRejects(() => replace(ANNA, '/readable'), NodeAccessDeniedError);
    await replace(ANNA, '/writable');
    await assertRejects(() => replace(ADMIN_ACCESS, '/missing'), NodeNotFoundError);
    await assertRejects(() => replace(ADMIN_ACCESS, '/folder'), NodeNotSupportedError);
    await assertRejects(() => replace(ADMIN_ACCESS, '/original'), NodeFrozenError);
    assertEquals([await read('/readable'), await read('/writable'), await read('/original')], ['x', 'changed', 'x']);
  });
};

for (const rootMount of [false, true]) {
  Deno.test(`VFS rewrite${rootMount ? ' in a mount' : ''}`, async (t) => {
    const ctx = await createTestVfs({ rootMount });
    try {
      await steps(t, ctx.vfs);
    } finally {
      await ctx.dispose();
    }
  });
}

Deno.test('VFS rewrite of a file whose storage is not made yet takes it as empty', async () => {
  const { vfs, dispose } = await createTestVfs();
  // `create` commits the node, then makes its storage; here that waits until a change has read the file.
  const { file } = (vfs as unknown as { regs: { file: FileRegistryIf } }).regs;
  const touch = file.touch.bind(file);
  const read = Promise.withResolvers<void>();
  const committed = Promise.withResolvers<void>();
  let held = false;
  file.touch = async (id, opts) => {
    if (!held) {
      held = true;
      committed.resolve();
      await read.promise;
    }
    return await touch(id, opts);
  };
  try {
    const creating = vfs.create(ADMIN_ACCESS, 'file', '/', 'new', { attrs: { size: 0 } });
    await committed.promise;
    const change = (line: string) =>
      vfs.rewrite(ADMIN_ACCESS, '/new', (text) => {
        read.resolve();
        return `${text}${line}\n`;
      });
    try {
      await Promise.all(['a', 'b', 'c'].map(change));
    } finally {
      read.resolve();
      await creating;
    }
    const handle = await vfs.open(ADMIN_ACCESS, '/new', { mode: 'r' });
    const text = await new Response(handle.readable).text();
    await handle.close();
    assertEquals(text.trim().split('\n').sort(), ['a', 'b', 'c']);
    file.exists = () => Promise.resolve(false);
    file.open = (id) => Promise.reject(new Error(`resource not found: ${id}`));
    await assertRejects(() => vfs.rewrite(ADMIN_ACCESS, '/new', () => 'changed'), Error, 'resource not found');
  } finally {
    await dispose();
  }
});

pgTest('VFS rewrite on PostgreSQL', async (t) => {
  const ctx = pgTestContext();
  const router = new RouterManager();
  await router.init();
  router.release();
  const vfs = await createPgTestVfs(router, { pool: ctx.pool, prefix: ctx.prefix });
  try {
    await steps(t, vfs);
  } finally {
    await vfs.dispose();
    await router.dispose();
    await ctx.teardown();
  }
});
