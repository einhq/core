import { globToRegex } from '../glob/glob.ts';

/**
 * How an event is matched against what waits for it: its type, the folder its subject lies in, and
 * the values it carries. A pipeline's trigger and an automation's event node are both read by these
 * rules.
 */

/** Whether an event's type is one `pattern` names, word by word: `*` is any one word, `#` any number of them. */
export const eventTypeMatches = (pattern: string, type: string): boolean => {
  const want = pattern.split('.');
  const have = type.split('.');
  const match = (i: number, j: number): boolean => {
    if (i === want.length) return j === have.length;
    if (want[i] === '#') return match(i + 1, j) || (j < have.length && match(i, j + 1));
    return j < have.length && (want[i] === '*' || want[i] === have[j]) && match(i + 1, j + 1);
  };
  return match(0, 0);
};

/** Whether `path` is `folder` or lies anywhere in it. Everything lies in `/`. */
export const pathIsUnder = (folder: string, path: string): boolean => {
  const root = folder.replace(/\/+$/, '');
  return path === root || path.startsWith(`${root}/`);
};

export type TextMatchOptions = {
  /** The text is a path: `*`, `?` and `[…]` stay within one name, and `**` crosses `/`. */
  pathname?: boolean;
  /** Upper and lower case are alike. */
  ignoreCase?: boolean;
};

/**
 * Whether `text` matches the glob `pattern`: `*` any text, `?` one character, `[abc]` one of those,
 * `[!abc]` one that is none of them. A text also matches a pattern spelled exactly like it, so a
 * name with brackets in it needs no escaping, and one that is no valid glob matches only itself.
 */
export const textMatches = (pattern: string, text: string, { pathname, ignoreCase }: TextMatchOptions = {}): boolean => {
  if (pattern === text || (ignoreCase && pattern.toLowerCase() === text.toLowerCase())) return true;
  try {
    return new RegExp(globToRegex(pattern, { pathname }).source, ignoreCase ? 'iu' : '').test(text);
  } catch {
    return false;
  }
};

/** Whether a field's value is a path, by its name: `path`, or one that ends in `Path`. */
const isPathField = (field: string): boolean => field === 'path' || field.endsWith('Path');

/**
 * The first of `fields` whose value matches none of its globs, or undefined when every one
 * matches. `valueOf` reads a field of the event; one it answers undefined for matches nothing.
 */
export const unmatchedField = (fields: Record<string, string | string[]>, valueOf: (field: string) => string | undefined): string | undefined =>
  Object.keys(fields).find((field) => {
    const value = valueOf(field);
    const pathname = isPathField(field);
    return value === undefined || ![fields[field]].flat().some((glob) => textMatches(glob, value, { pathname }));
  });
