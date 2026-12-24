import { assertEquals, assertRejects } from '@std/assert';
import type { Command } from '../../../client/mod.ts';
import { followMoves, pathMoveLines, readPathMoves } from '../mod.ts';

const vfsWith = (...there: string[]) => ({ exists: (_access: unknown, path: string) => Promise.resolve(there.includes(path)) }) as unknown as Command['sys']['vfs'];

Deno.test('followMoves: a path goes with the node or the folder it is in, through each move in turn', async () => {
  const moves = [{ from: '/a/One', to: '/a/Two' }, { from: '/a/Two/x.jpg', to: '/a/Two/y.jpg' }, { from: '/a/Two', to: '/b/Three' }];
  assertEquals(
    [...await followMoves(vfsWith(), ['/a/One', '/a/One/x.jpg', '/a/One/z.jpg', '/a/One_More', '/a', '/a/One'], moves)],
    [['/a/One', '/b/Three'], ['/a/One/x.jpg', '/b/Three/y.jpg'], ['/a/One/z.jpg', '/b/Three/z.jpg']],
  );
});

Deno.test('followMoves: a path that leads somewhere still is left, and so is one moved back', async () => {
  const saved = [{ from: '/a/x.jpg', to: '/a/x.jpg~' }, { from: '/a/.x.tmp', to: '/a/x.jpg' }];
  assertEquals((await followMoves(vfsWith('/a/x.jpg'), ['/a/x.jpg'], saved)).size, 0);
  assertEquals((await followMoves(vfsWith(), ['/a/x'], [{ from: '/a/x', to: '/a/y' }, { from: '/a/y', to: '/a/x' }])).size, 0);
});

Deno.test('readPathMoves: two paths, or lines on stdin, and nothing else', async () => {
  const run = (args: string[], text = '') =>
    readPathMoves({
      args,
      stdin: {
        name: '-',
        async *chunks() {},
        async *lines() {
          yield* text.split('\n');
        },
        text: () => Promise.resolve(text),
      },
    });
  const moves = [{ from: '/a b', to: "/c'd" }, { from: '/e', to: '/f\ng' }];
  assertEquals(await run(['/a b', "/c'd"]), [moves[0]]);
  assertEquals(await run(['-'], pathMoveLines(moves)), moves);
  assertEquals(await run(['-'], ''), []);
  await assertRejects(() => run(['/a']), Error, 'the old path and the new one');
  await assertRejects(() => run(['--dry-run', '/a', '/b']), Error, 'unknown flag --dry-run');
  await assertRejects(() => run(['a', '/b']), Error, 'not a move');
  await assertRejects(() => run(['/', '/b']), Error, 'not a move');
  await assertRejects(() => run(['-'], '{"from":"/a"}'), Error, 'not a move');
});
