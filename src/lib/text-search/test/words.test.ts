/** Passages cut, ranked by a query's words, rankings merged, and the lines a hit is shown with. */
import { assert, assertEquals } from '@std/assert';
import { countText, cutText, mergeRankings, plainText, rankByWords, snippetOf } from '../words.ts';

const counted = (texts: Record<string, string>, titles: Record<string, string> = {}) =>
  Object.entries(texts).map(([name, text]) => ({ name, ...countText(text, { title: titles[name] }) }));
const names = (found: { passage: { name: string } }[]) => found.map(({ passage }) => passage.name);

Deno.test('a text is cut at blank lines, a paragraph longer than a piece at its spaces, and nothing is lost', () => {
  assertEquals(cutText('One.\n\nTwo.', 100), ['One.\n\nTwo.']);
  assertEquals(cutText('One.\n\nTwo.\n\nThree.', 11), ['One.\n\nTwo.', 'Three.']);
  const long = 'word '.repeat(50).trim();
  const pieces = cutText(`Start.\n\n${long}`, 60);
  assert(pieces.every((piece) => piece.length <= 60), JSON.stringify(pieces));
  assertEquals(pieces.join(' '), `Start. ${long}`);
  assertEquals(cutText('x'.repeat(25), 10).map((piece) => piece.length), [10, 10, 5]);
});

Deno.test('a passage ranks by the rarer of its words, its title and heading, and the query as written', () => {
  const passages = counted({ a: 'The boat left. The boat came back.', b: 'The lamp burned in the boat.', c: 'Nothing of it.' });
  assertEquals(names(rankByWords(passages, 'boat lamp')), ['b', 'a']);
  assertEquals(rankByWords(passages, 'the of'), []);
  assertEquals(names(rankByWords(counted({ a: 'A storm.', b: 'A storm.' }, { b: 'The storm' }), 'storms')), ['b', 'a']);
  assertEquals(names(rankByWords(counted({ a: 'left the boat, harbour', b: 'the boat left harbour' }), 'boat left')), ['b', 'a']);
  assertEquals(names(rankByWords(counted({ a: 'Ett farväl på bryggan' }), 'farval')), ['a']);
});

Deno.test('what two rankings both have comes before what one of them has', () => {
  const merged = mergeRankings(['a', 'b', 'c'], ['d', 'b']);
  assertEquals(merged.map(({ key }) => key), ['b', 'a', 'd', 'c']);
  assertEquals(merged.map(({ ranks }) => ranks), [[2, 2], [1, undefined], [undefined, 1], [3, undefined]]);
  assertEquals(mergeRankings([], []), []);
});

Deno.test('a snippet is in plain words, around the first word asked for, else the start', () => {
  assertEquals(plainText('# The [lamp](x.md)\n\n*Dark* `now`'), 'The lamp Dark now');
  const text = `${'filler '.repeat(60)}the lighthouse stood ${'after '.repeat(60)}`.trim();
  const snippet = snippetOf(text, 'lighthouse');
  assert(snippet.startsWith('… ') && snippet.endsWith(' …') && snippet.includes('lighthouse stood'), snippet);
  // Not at a small word, nor inside another.
  assert(snippetOf(`They gathered there. ${text}`, 'the light').includes('lighthouse'));
  assert(snippetOf(text, 'boat').startsWith('filler filler'));
  assertEquals(snippetOf('Short.', 'boat'), 'Short.');
});
