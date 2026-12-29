import { nameLanguage } from '../signals/config.ts';

/**
 * Names in the order the archive's language has them (`nameLanguage`), never the browser's: a list
 * put in order here then reads as one a command answered in order, and the same for everyone.
 */

const collators = new Map<string, Intl.Collator>();

/** `a` against `b`, negative when `a` comes first. */
export const compareNames = (a: string, b: string): number => {
  const language = nameLanguage.value;
  let collator = collators.get(language);
  if (!collator) collators.set(language, collator = new Intl.Collator(language));
  return collator.compare(a, b);
};

const A_TO_Z = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
/** The letters a language has after Z. */
const AFTER_Z: Record<string, string> = { sv: 'ÅÄÖ' };

/**
 * What a name is under in a list by `compareNames`: the letter of the alphabet it comes after, so
 * Å is a letter of its own in Swedish and under A in English, and É under E in both; `0–9`; or
 * `#` for a name that begins with a mark, as one in quotes does. These come in the order `#`, `0–9`
 * and the letters, each once.
 */
export const initialOf = (name: string): string => {
  const first = [...name.trim().normalize('NFC')][0] ?? '';
  if (/\p{N}/u.test(first)) return '0–9';
  if (!/\p{L}/u.test(first)) return '#';
  const letter = first.toLocaleUpperCase();
  if (!/\p{Script=Latin}/u.test(letter)) return letter;
  return [...A_TO_Z, ...AFTER_Z[nameLanguage.value] ?? ''].findLast((each) => compareNames(each, letter) <= 0) ?? '#';
};
