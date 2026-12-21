/** The family tree's search and years. */

import { assertEquals } from '@std/assert';
import { familyYears, lifetime, livedWithin, nameMatches } from '../family-find.ts';
import type { FamilyGraph, FamilyNode } from '../family-layout.ts';

const person = (name: string, years: { born?: string; died?: string; fullname?: string } = {}): FamilyNode => ({
  path: `/archive/people/${name}`,
  name,
  parents: [],
  children: [],
  partners: [],
  parentCount: 0,
  childCount: 0,
  ...years,
});

const graphOf = (...nodes: FamilyNode[]): FamilyGraph => ({ root: nodes[0].path, nodes: Object.fromEntries(nodes.map((node) => [node.path, node])) });

Deno.test('family find: a lifetime from what is recorded', () => {
  assertEquals(lifetime(person('a', { born: '1850-03-01', died: '1920' }), 2026), [1850, 1920]);
  // One end known: a life of a hundred years from it, never past this year.
  assertEquals(lifetime(person('b', { born: '1810' }), 2026), [1810, 1910]);
  assertEquals(lifetime(person('c', { born: '1990' }), 2026), [1990, 2026]);
  assertEquals(lifetime(person('d', { died: '1700' }), 2026), [1600, 1700]);
  assertEquals(lifetime(person('e'), 2026), null);
});

Deno.test('family find: years keep those who lived in them, and those with no years', () => {
  const graph = graphOf(
    person('old', { born: '1700', died: '1760' }),
    person('mid', { born: '1750', died: '1820' }),
    person('new', { born: '1900', died: '1980' }),
    person('unknown'),
  );
  assertEquals(familyYears(graph, 2026), [1700, 1980]);
  const kept = [...livedWithin(graph, [1755, 1800], 2026)].map((path) => path.split('/').pop()).sort();
  assertEquals(kept, ['mid', 'old', 'unknown']);
});

Deno.test('family find: a name matches every word, accents aside', () => {
  const node = person('Anna Wrenfield', { fullname: 'Anna Élise Wrenfield' });
  assertEquals(nameMatches(node, 'elise'), true);
  assertEquals(nameMatches(node, 'elise ann'), true);
  assertEquals(nameMatches(node, 'anna andersson'), false);
  assertEquals(nameMatches(node, '  '), false);
});
