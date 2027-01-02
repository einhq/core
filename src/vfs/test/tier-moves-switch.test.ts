import { assertEquals } from '@std/assert';
import { TierMoves } from '../tier-moves.ts';

Deno.test('a file is free to be written once every switch of it is over', async () => {
  const moves = new TierMoves();
  const [first, second] = [moves.begin('boat'), moves.begin('boat')];
  let isOver = false;
  const waiting = moves.over('boat').then(() => isOver = true);
  first();
  first();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertEquals([isOver, moves.count], [false, 3]);
  second();
  await waiting;
  await moves.over('boat');
  assertEquals(moves.count, 4);
});
