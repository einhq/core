import { parseArgs as stdParseArgs } from '@std/cli/parse-args';

type ArgsOptions = Parameters<typeof stdParseArgs>[1];

/** Normalize a `string | string[] | undefined` option list to a flat array. */
const list = (value: unknown): string[] => {
  if (typeof value === 'string') {
    return [value];
  }

  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
};

/**
 * The options that take a value, alias groups included: with
 * `alias: { d: 'delimiter' }` and `string: ['delimiter']`, `-d` takes one too.
 */
const valueTakingNames = (options: ArgsOptions): Set<string> => {
  const groups: string[][] = [];

  for (const [name, aliases] of Object.entries(options?.alias ?? {})) {
    groups.push([name, ...list(aliases)]);
  }

  const takesValue = new Set([...list(options?.string), ...list(options?.collect)]);
  const boolean = new Set(list(options?.boolean));

  for (const group of groups) {
    if (group.some((name) => takesValue.has(name))) {
      for (const name of group) {
        takesValue.add(name);
      }
    }
  }

  return new Set([...takesValue].filter((name) => !boolean.has(name)));
};

/** The single-letter ones among `valueTakingNames`. */
const valueTakingLetters = (names: Set<string>): Set<string> => new Set([...names].filter((name) => name.length === 1));

/**
 * Attach an empty value or a lone `-` to the option before it, so `--text ''` becomes `--text=`,
 * `-t ''` becomes `-t=` and `--body -` becomes `--body=-`.
 *
 * `@std/cli` takes neither as an option's value: it sets the option to `''` and keeps the argument
 * as a positional, so `file-set-description --text '' <file>` would read `''` as the file, where
 * the caller means "clear it", and `comment add <path> --body -` would add an empty comment, where
 * the caller means "read it from stdin".
 */
const attachBareValues = (args: string[], names: Set<string>): string[] => {
  if (names.size === 0) {
    return args;
  }

  const out: string[] = [];
  let literal = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    literal ||= arg === '--';
    const name = literal ? undefined : /^--?([^-=][^=]*)$/.exec(arg)?.[1];
    const value = args[i + 1];
    if (name !== undefined && names.has(name) && (arg.startsWith('--') || name.length === 1) && (value === '' || value === '-')) {
      out.push(`${arg}=${value}`);
      i++;
      continue;
    }
    out.push(arg);
  }

  return out;
};

/**
 * Split values attached to a short option off into their own argument, so
 * `-d:` becomes `-d` `:` and `-xvffile.tar` becomes `-xvf` `file.tar`.
 *
 * `@std/cli` only does this when the value is a number, so `-f2` parses but
 * `-d:` sets the delimiter to `''` and an option named `:` to true. An empty
 * delimiter is not an error either — `line.split('')` cuts the line into
 * characters — so `cut -d" " -f2` would return the second *character*.
 * `-d=x` and a value in the next argument are left to `@std/cli`, which
 * already handles both.
 */
const splitAttachedValues = (args: string[], letters: Set<string>): string[] => {
  if (letters.size === 0) {
    return args;
  }

  const out: string[] = [];
  let literal = false;

  for (const arg of args) {
    if (literal || !/^-[A-Za-z]/.test(arg)) {
      literal ||= arg === '--';
      out.push(arg);
      continue;
    }

    // A short-option cluster: everything after the first option that takes a
    // value is that value, whatever it looks like.
    const at = [...arg].findIndex((c, i) => i > 0 && letters.has(c));
    const value = at === -1 ? '' : arg.slice(at + 1);

    if (at === -1 || value === '' || value.startsWith('=')) {
      out.push(arg);
      continue;
    }

    out.push(arg.slice(0, at + 1), value);
  }

  return out;
};

/**
 * Every declared boolean `x` is negatable as `--no-x`, unless the command declares `no-x` itself.
 *
 * `@std/cli` reads `--no-x` for a boolean that is not `negatable` as an option named `no-x`, which
 * takes the argument after it as its value: `ls --no-a /var` would drop `/var`.
 */
const withNegatableBooleans = (options: ArgsOptions): ArgsOptions => {
  const boolean = list(options?.boolean);
  if (boolean.length === 0) {
    return options;
  }

  const negatable = boolean.filter((name) => !boolean.includes(`no-${name}`));
  return { ...options, negatable: [...list(options?.negatable), ...negatable] };
};

/**
 * Keep every positional a string: `@std/cli` turns one that looks like a number into a number, so
 * `007` would arrive as `7`, `1e3` as `1000` and a 19-digit id rounded. A command that wants a
 * number converts its own argument.
 */
const withStringPositionals = (options: ArgsOptions): ArgsOptions => ({ ...options, string: [...list(options?.string), '_'] });

/** `R` with `_` as `string[]`; a mapped type, since `Omit` would collapse `R`'s index signature. */
type StringPositionals<R> = { [K in keyof R]: K extends '_' ? string[] : R[K] };

/** Retype `f` to return `_` as `string[]`, keeping its generic signature. */
const typedPositionals = <A extends unknown[], R>(f: (...args: A) => R) => f as unknown as (...args: A) => StringPositionals<R>;

/** Options a command was given and does not have, thrown by `parseArgs`. The execution manager reports it in the command's name. */
export class UnknownFlagsError extends Error {
  constructor(readonly flags: string[]) {
    const negative = flags.find((flag) => /^-\d+(\.\d+)?$/.test(flag));
    super(`unknown flag ${flags.join(' ')}${negative ? ` (a negative number is written --option=${negative}, or after --)` : ''}`);
  }
}

/**
 * `@std/cli`'s parseArgs, with positionals kept strings, values attached to a short option
 * understood and every declared boolean negatable. Same signature, except that `_` is `string[]` —
 * use this everywhere instead of importing `@std/cli` directly.
 *
 * An option not declared in `boolean`, `string`, `collect` or `alias` throws `UnknownFlagsError`,
 * unless the caller gives an `unknown` hook of its own. `@std/cli` would read the argument after it
 * as its value, so `grep -Q pattern` would lose the pattern. So a command declares every option it
 * reads, and one that takes none still parses its arguments.
 */
export const parseArgs = typedPositionals(
  ((args: string[], options?: ArgsOptions) => {
    const names = valueTakingNames(options);
    const unknown: string[] = [];
    const parsed = stdParseArgs(
      splitAttachedValues(attachBareValues(args, names), valueTakingLetters(names)),
      { unknown: collectUnknownFlags(unknown), ...withNegatableBooleans(withStringPositionals(options)) },
    );
    // By name alone: the value of a mistyped option may be a password.
    if (unknown.length > 0) throw new UnknownFlagsError([...new Set(unknown.map((flag) => flag.split('=')[0]))]);
    return parsed;
  }) as typeof stdParseArgs,
);

/**
 * Collect the flags a caller passed that the command never declared, as `parseArgs`'s `unknown`
 * hook, for a command that answers some of them in its own words. Without a hook `parseArgs`
 * refuses them itself.
 *
 * Positionals reach the same hook with no `key`; those pass through untouched.
 * So does anything after `--`, which `parseArgs` never offers here. A short
 * cluster reports its raw argument once however many letters are in it: `-1234`
 * fires four times and is reported as `-1234`.
 */
export const collectUnknownFlags = (into: string[]) => (arg: string, key?: string): boolean => {
  if (key === undefined) {
    return true;
  }

  if (!into.includes(arg)) {
    into.push(arg);
  }

  return false;
};

/** The subset of a command this needs: enough to name itself and write to stderr. */
type FlagErrorSink = {
  readonly name: string;
  writeError(data: string): Promise<void>;
};

/**
 * Report whatever `collectUnknownFlags` gathered. True means the caller should stop —
 * `if (await reportUnknownFlags(cmd, unknown)) return 1;`.
 */
export const reportUnknownFlags = async (cmd: FlagErrorSink, unknown: string[]): Promise<boolean> => {
  if (unknown.length === 0) {
    return false;
  }

  await cmd.writeError(`${cmd.name}: unknown flag ${unknown.join(' ')}\n`);
  return true;
};

/**
 * Rewrite the obsolescent `-NUM` count form to `-<letter> NUM`, for the handful
 * of commands that accept it: `head -5` means `head -n 5`, `tail -20` means
 * `tail -n 20`. The count may name its unit, `c` for bytes or `l` for lines, and
 * `f` for following: `tail -1c` is `tail -c 1`, `tail -5f` is `tail -n 5 -f`.
 *
 * It has to happen before parsing, because `@std/cli` reads `-5` as a short
 * option named `5` and `-12` as the cluster `-1 -2` — neither of which any
 * command declares — and takes the operand as its value: `head -5 file` would
 * parse as `{"5": "file"}` with an empty `_`.
 *
 * Only digits, with those letters after them, qualify. `-5.5` is not a line count, and anything
 * after `--` is an operand.
 */
export const expandCountFlag = (args: string[], letter = 'n'): string[] => {
  const out: string[] = [];
  let literal = false;

  for (const arg of args) {
    if (literal) {
      out.push(arg);
      continue;
    }

    if (arg === '--') {
      literal = true;
      out.push(arg);
      continue;
    }

    const [, count, unit, follow] = /^-(\d+)([cl]?)(f?)$/.exec(arg) ?? [];
    if (count !== undefined) {
      out.push(`-${unit === 'c' ? 'c' : unit === 'l' ? 'n' : letter}`, count, ...(follow ? ['-f'] : []));
      continue;
    }

    out.push(arg);
  }

  return out;
};
