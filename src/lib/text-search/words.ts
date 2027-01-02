/**
 * Passages of text ranked by the words of a query (BM25), rankings merged, and the lines a hit is shown with. Pure.
 */

/** BM25's term saturation and length normalisation. */
const K1 = 1.2;
const B = 0.75;
/** What a query word in a passage's title, and in its heading, adds to its share. */
const IN_TITLE = 1;
const IN_HEADING = 0.8;
/** How much more a passage scores that holds the query as it is written. */
const AS_WRITTEN = 1.5;
/** Reciprocal rank fusion's constant: a hit's share is 1 / (K + its rank). */
const RRF_K = 60;
/** Characters of a snippet. */
const SNIPPET = 220;

const STOP_WORDS = new Set(
  'a an and are as at be by for from how in is it of on or that the this to was what when which with'.split(' '),
);

const folded = (text: string): string => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

/** The words of a text that say what it is about: lower case, accents dropped, stop words left out. A hit's are marked by them. */
export const tellingWords = (text: string): string[] => folded(text).split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 1 && !STOP_WORDS.has(word));

/** A text's words as they are counted: the telling ones, a plural `s` dropped so "services" meets "service". */
const wordsOf = (text: string): string[] =>
  tellingWords(text)
    .map((word) => word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word);

/** Markdown as words to read: marks dropped, links as their text, every run of space one space. */
export const plainText = (text: string): string =>
  text.replace(/```[^\n]*\n?/g, '').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/^#{1,6}\s+/gm, '').replace(/[*_`>|]/g, '').replace(/\s+/g, ' ').trim();

/** `text` in pieces of at most `most` characters: at blank lines where it can, else at spaces, else anywhere. */
export const cutText = (text: string, most: number): string[] => {
  if (text.length <= most) return [text];
  const pieces: string[] = [];
  let current = '';
  const push = () => {
    if (current.trim()) pieces.push(current.trim());
    current = '';
  };
  for (const paragraph of text.split(/\n\s*\n/)) {
    if (paragraph.length > most) {
      push();
      let rest = paragraph;
      while (rest.length > most) {
        const space = rest.lastIndexOf(' ', most);
        const at = space > most / 2 ? space : most;
        pieces.push(rest.slice(0, at).trim());
        rest = rest.slice(at);
      }
      current = rest;
      continue;
    }
    if (current && current.length + paragraph.length + 2 > most) push();
    current = current ? `${current}\n\n${paragraph}` : paragraph;
  }
  push();
  return pieces;
};

/** A passage with its words counted, as `rankByWords` reads it. */
export type CountedText = { counts: Map<string, number>; length: number; headingWords: Set<string>; titleWords: Set<string>; plain: string };

/** Count a passage's words. Its `heading` counts besides its text, and its `title` more, which stands on one passage of a longer text so that the others are not hits for it. */
export const countText = (text: string, { title = '', heading = '' }: { title?: string; heading?: string } = {}): CountedText => {
  const counts = new Map<string, number>();
  const words = wordsOf(text);
  for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
  return { counts, length: words.length, headingWords: new Set(wordsOf(heading)), titleWords: new Set(wordsOf(title)), plain: plainText(text) };
};

/** The `passages` that hold any word of `query`, the best first. Scores are comparable within one ranking alone. */
export const rankByWords = <T extends CountedText>(passages: readonly T[], query: string): { passage: T; score: number }[] => {
  const asked = [...new Set(wordsOf(query))];
  if (asked.length === 0) return [];
  const average = passages.reduce((sum, { length }) => sum + length, 0) / Math.max(1, passages.length);
  const holds = ({ counts, headingWords, titleWords }: T, word: string) => counts.has(word) || headingWords.has(word) || titleWords.has(word);
  const weights = new Map(asked.map((word) => {
    const having = passages.filter((passage) => holds(passage, word)).length;
    return [word, Math.log(1 + (passages.length - having + 0.5) / (having + 0.5))];
  }));
  const written = query.trim().toLocaleLowerCase();
  const found: { passage: T; score: number }[] = [];
  for (const passage of passages) {
    let score = 0;
    for (const word of asked) {
      const count = passage.counts.get(word) ?? 0;
      const share = count * (K1 + 1) / (count + K1 * (1 - B + B * passage.length / Math.max(1, average))) +
        (passage.titleWords.has(word) ? IN_TITLE : 0) + (passage.headingWords.has(word) ? IN_HEADING : 0);
      score += weights.get(word)! * share;
    }
    if (score <= 0) continue;
    if (asked.length > 1 && passage.plain.toLocaleLowerCase().includes(written)) score *= AS_WRITTEN;
    found.push({ passage, score });
  }
  return found.sort((a, b) => b.score - a.score);
};

/** What `rankings` of the same keys say together, by reciprocal rank fusion, so that their scores need no common scale: the best first, each with its rank in each, from 1. */
export const mergeRankings = (...rankings: readonly (readonly string[])[]): { key: string; score: number; ranks: (number | undefined)[] }[] => {
  const merged = new Map<string, { key: string; score: number; ranks: (number | undefined)[] }>();
  for (const [which, ranking] of rankings.entries()) {
    for (const [at, key] of ranking.entries()) {
      let own = merged.get(key);
      if (!own) merged.set(key, own = { key, score: 0, ranks: rankings.map(() => undefined) });
      own.ranks[which] = at + 1;
      own.score += 1 / (RRF_K + at + 1);
    }
  }
  return [...merged.values()].sort((a, b) => b.score - a.score);
};

/** A few lines of `plain`, around the first of the query's words it holds, else its start. */
export const snippetOf = (plain: string, query: string): string => {
  // Each letter stays where it is: folded as the words are, one may become several.
  const lower = ` ${plain.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, ' ')}`;
  const at = Math.min(...wordsOf(query).map((word) => lower.indexOf(` ${word}`)).filter((index) => index >= 0), Infinity);
  const start = Number.isFinite(at) ? Math.max(0, at - SNIPPET / 3) : 0;
  const from = start > 0 ? plain.indexOf(' ', start) + 1 || start : 0;
  const cut = plain.slice(from, from + SNIPPET);
  const isCut = from + SNIPPET < plain.length;
  const end = isCut ? cut.lastIndexOf(' ') : cut.length;
  return `${from > 0 ? '… ' : ''}${cut.slice(0, end > SNIPPET / 2 ? end : cut.length).trim()}${isCut ? ' …' : ''}`;
};
