import { assertEquals } from '@std/assert';
import type { NodeTypeFact } from '@ein/api';
import { factAttrs, factText } from '../kind-facts.ts';

const ALBUM: NodeTypeFact[] = [{ when: 'timeStart', until: 'timeEnd' }, { when: 'auto.start', until: 'auto.end' }];
const PERSON: NodeTypeFact[] = [{ born: 'born', died: 'died' }];

Deno.test('factAttrs: every attr the facts are read off, once', () => {
  assertEquals(factAttrs([{ facts: ALBUM }, { facts: PERSON }, {}, { facts: [{ minutes: 'time' }, { text: 'city' }, { text: 'city' }] }]), [
    'timeStart',
    'timeEnd',
    'auto.start',
    'auto.end',
    'born',
    'bornQualifier',
    'died',
    'diedQualifier',
    'time',
    'city',
  ]);
});

Deno.test('factText: the first fact a node has, a nested attr by its dotted name', () => {
  assertEquals(factText(ALBUM, { timeStart: '1998-06-12', timeEnd: '1998-06-14', 'auto.start': '1997' }), '12–14 juni 1998');
  assertEquals(factText(ALBUM, { 'auto.start': '1998' }), '1998');
  assertEquals(factText(ALBUM, {}), '');
  assertEquals(factText(undefined, { timeStart: '1998' }), '');
});

Deno.test("factText: a person's years, no surer than they are known", () => {
  assertEquals(factText(PERSON, { born: '1931-05-02', died: '2004' }), '1931 – 2004');
  assertEquals(factText(PERSON, { born: '1983-01-04' }), 'b. 1983');
  assertEquals(factText(PERSON, { born: '1890', bornQualifier: 'about', died: '1950' }), '~1890 – 1950');
});

Deno.test('factText: minutes, and what an attr holds', () => {
  assertEquals(factText([{ minutes: 'time' }], { time: 70 }), '1 h 10 min');
  assertEquals(factText([{ minutes: 'time' }, { text: 'kind' }], { time: 0, kind: 'soup' }), 'soup');
  assertEquals(factText([{ text: 'year' }], { year: 1993 }), '1993');
  assertEquals(factText([{ text: 'year' }], { year: { of: 1993 } }), '');
});
