/**
 * What the family tree's search and years go by: when each person lived, and whether their name
 * answers a search. Pure, beside `family-layout.ts`, so both are asserted on rather than looked at.
 */

import type { FamilyGraph, FamilyNode } from './family-layout.ts';

/** How long a life with one end recorded is taken to run from it. */
const LIFE_YEARS = 100;

const yearOf = (date?: string): number | undefined => {
  const year = date ? Number.parseInt(date.slice(0, 4), 10) : Number.NaN;
  return Number.isFinite(year) ? year : undefined;
};

/**
 * The years a person lived, `null` when nothing says: from birth to death, a life of
 * `LIFE_YEARS` from the one end known, and no later than `now` for someone with no death recorded.
 */
export function lifetime(node: FamilyNode, now: number): [number, number] | null {
  const born = yearOf(node.born);
  const died = yearOf(node.died);
  if (born !== undefined && died !== undefined) return [born, died];
  if (born !== undefined) return [born, Math.max(born, Math.min(now, born + LIFE_YEARS))];
  if (died !== undefined) return [died - LIFE_YEARS, died];
  return null;
}

/** The first and last year anyone in the graph lived, `null` when nobody has a year. */
export function familyYears(graph: FamilyGraph, now: number): [number, number] | null {
  let first = Infinity;
  let last = -Infinity;
  for (const node of Object.values(graph.nodes)) {
    const life = lifetime(node, now);
    if (!life) continue;
    first = Math.min(first, life[0]);
    last = Math.max(last, life[1]);
  }
  return first <= last ? [first, last] : null;
}

/**
 * The people whose lives overlap `from`–`to`. Someone with no year at all is kept: nothing says
 * they fall outside.
 */
export function livedWithin(graph: FamilyGraph, [from, to]: [number, number], now: number): Set<string> {
  const kept = new Set<string>();
  for (const [path, node] of Object.entries(graph.nodes)) {
    const life = lifetime(node, now);
    if (!life || (life[0] <= to && life[1] >= from)) kept.add(path);
  }
  return kept;
}

/** Lower case without accents, so `ostrom` finds Öström. */
const fold = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** Whether every word of `query` is in the person's name or full name. An empty query matches nobody. */
export function nameMatches(node: FamilyNode, query: string): boolean {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return false;
  const name = fold(`${node.name} ${node.fullname ?? ''}`);
  return words.every((word) => name.includes(word));
}
