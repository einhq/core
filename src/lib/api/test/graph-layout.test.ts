import { assertEquals } from '@std/assert';
import { loopWires, placeNodes } from '../graph-layout.ts';

const cells = (places: Map<string, [number, number]>) => Object.fromEntries(places);
const unit = { column: 1, row: 1 };

Deno.test('layout: each node stands after the furthest one wired into it', () => {
  assertEquals(
    cells(placeNodes([{ id: 'a', targets: ['b', 'c'] }, { id: 'b', targets: ['c'] }, { id: 'c', targets: [] }], unit)),
    { a: [0, 0], b: [1, 0], c: [2, 0] },
  );
});

Deno.test('layout: a wire that closes a circle moves nothing, and which one it is follows from where the graph is read', () => {
  const circle = [{ id: 'a', targets: ['b'] }, { id: 'b', targets: ['c'] }, { id: 'c', targets: ['a'] }];
  assertEquals(loopWires(circle), new Map([['c', new Set(['a'])]]));
  assertEquals(loopWires(circle, ['b']), new Map([['a', new Set(['b'])]]));
  assertEquals(cells(placeNodes(circle, { ...unit, first: ['b'] })), { b: [0, 0], c: [1, 0], a: [2, 0] });
  assertEquals(loopWires([{ id: 'a', targets: ['a', 'gone'] }]), new Map([['a', new Set(['a'])]]));
});

Deno.test('layout: close puts a node nothing is wired into just before what it sends to, but for the first', () => {
  const nodes = [{ id: 'a', targets: ['b'] }, { id: 'b', targets: ['c'] }, { id: 'c', targets: [] }, { id: 'late', targets: ['c'] }];
  assertEquals(placeNodes(nodes, unit).get('late')?.[0], 0);
  assertEquals(placeNodes(nodes, { ...unit, close: true }).get('late')?.[0], 1);
  assertEquals(placeNodes(nodes, { ...unit, close: true, first: ['late'] }).get('late')?.[0], 0);
});
