/** Lines between cards of any size: they meet the cards' edges, and an arrowhead points where its line goes. */
import { assertAlmostEquals, assertEquals } from '@std/assert';
import { arrowHead, lineBetween, linePath } from '../graph.ts';

const box = (x: number, y: number, width = 100, height = 50) => ({ x, y, width, height });

Deno.test('a line leaves and arrives at the edges, on any side', () => {
  assertEquals(lineBetween(box(0, 0), box(300, 0)), { x1: 100, y1: 25, x2: 300, y2: 25 });
  assertEquals(lineBetween(box(300, 0), box(0, 0)), { x1: 300, y1: 25, x2: 100, y2: 25 });
  assertEquals(lineBetween(box(0, 0), box(0, 200)), { x1: 50, y1: 50, x2: 50, y2: 200 });
});

Deno.test('cards of different sizes are each met at their own edge', () => {
  const line = lineBetween(box(0, 0, 40, 40), box(200, 100, 400, 300))!;
  // Middles (20, 20) and (400, 250): out through the right of the small one, in through the top or left of the large.
  assertEquals(line.x1, 40);
  assertAlmostEquals((line.y2 - line.y1) / (line.x2 - line.x1), 230 / 380);
  assertEquals(line.x2 === 200 || Math.abs(line.y2 - 100) < 1e-9, true);
});

Deno.test('cards over each other have no line between them', () => {
  assertEquals(lineBetween(box(0, 0), box(50, 10)), undefined);
  assertEquals(lineBetween(box(0, 0), box(0, 0)), undefined);
  assertEquals(lineBetween(box(0, 0, 400, 400), box(150, 150, 20, 20)), undefined);
});

Deno.test('a line and its head as paths', () => {
  const line = { x1: 0, y1: 0, x2: 100, y2: 0 };
  assertEquals(linePath(line), 'M 0 0 L 100 0');
  assertEquals(arrowHead(line, 10), 'M 100 0 L 90 4.5 L 90 -4.5 Z');
});
