/**
 * What is said of a node beside its name where kinds are mixed, from what its type's `facts` name
 * (`nodeTypes` in `mod.json`): an album's dates, a recipe's time.
 */

import type { NodeTypeFact } from '@ein/api';
import type { FamilyNode } from './family-layout.ts';
import { formatMinutes, formatWhen } from './format.ts';
import { lifeSpan } from './life-span.ts';

type DateQualifier = FamilyNode['bornQualifier'];

/** The attr beside a year's that says how sure it is. */
const qualifierOf = (attr: string): string => `${attr}Qualifier`;

const attrsOf = (fact: NodeTypeFact): (string | undefined)[] => {
  if ('when' in fact) return [fact.when, fact.until];
  if ('born' in fact) return [fact.born, fact.died].flatMap((attr) => attr ? [attr, qualifierOf(attr)] : []);
  return ['minutes' in fact ? fact.minutes : fact.text];
};

/** Every attr these types' facts are read off, for a search to answer them of each hit (`--attrs`). */
export const factAttrs = (types: readonly { facts?: readonly NodeTypeFact[] }[]): string[] => [
  ...new Set(types.flatMap(({ facts }) => (facts ?? []).flatMap(attrsOf)).filter((attr) => attr !== undefined)),
];

/** The first of a type's facts that a node has, in words, from its attrs by the names they were asked by; empty when it has none. */
export const factText = (facts: readonly NodeTypeFact[] | undefined, attrs: Record<string, unknown> | undefined): string => {
  const read = (attr: string | undefined): string | undefined => {
    const value = attr === undefined ? undefined : attrs?.[attr];
    return typeof value === 'string' && value ? value : typeof value === 'number' ? String(value) : undefined;
  };
  for (const fact of facts ?? []) {
    let said: string | undefined;
    if ('when' in fact) said = formatWhen(read(fact.when), read(fact.until));
    else if ('born' in fact) {
      const [born, bornQualifier, died, diedQualifier] = [fact.born, qualifierOf(fact.born), fact.died, fact.died && qualifierOf(fact.died)].map(read);
      said = lifeSpan({ born, died, bornQualifier: bornQualifier as DateQualifier, diedQualifier: diedQualifier as DateQualifier });
    } else if ('minutes' in fact) said = Number(read(fact.minutes)) > 0 ? formatMinutes(Number(read(fact.minutes))) : undefined;
    else said = read(fact.text);
    if (said) return said;
  }
  return '';
};
