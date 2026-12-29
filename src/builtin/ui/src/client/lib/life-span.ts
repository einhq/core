import type { FamilyNode } from './family-layout.ts';

/** A date's year as a card has room for it: `~1948` about then, `<1948` before, `>1948` after, else `1948`. */
const year = (date: string | undefined, qualifier: string | undefined): string | undefined => {
  const y = date?.slice(0, 4);
  if (!y) return undefined;
  if (qualifier === 'about') return `~${y}`;
  if (qualifier === 'before') return `<${y}`;
  if (qualifier === 'after') return `>${y}`;
  return y;
};

/** `1948 – 2011`, `b. 1948`, `d. 2011`, or nothing; an uncertain year as `year` shows it. */
export function lifeSpan(node: Pick<FamilyNode, 'born' | 'died' | 'bornQualifier' | 'diedQualifier'>): string | undefined {
  const born = year(node.born, node.bornQualifier);
  const died = year(node.died, node.diedQualifier);
  if (born && died) return `${born} – ${died}`;
  if (born) return `b. ${born}`;
  if (died) return `d. ${died}`;
  return undefined;
}
