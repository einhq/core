/**
 * sed: stream editor for filtering and transforming text in pipes.
 *
 * Supported: s/re/repl/flags (g, i/I, p, Nth, alt delimiters, & and \1 backrefs),
 * p (print) and d (delete), with addressing (line N, $, /regex/, ranges, and !
 * negation), -n (suppress auto-print), -e SCRIPT (repeatable), and ; / newline
 * separated commands. FILE args are read from the VFS; stdin is used if none, and for `-`.
 * -i[SUFFIX] / --in-place[=SUFFIX] edits each FILE in place instead, as a stream of its own, and
 * with a SUFFIX keeps the original beside it under its name and the suffix. As in GNU sed, the
 * suffix is attached: `-ie` keeps a backup ending in `e`, it is not `-i -e`. An option not listed
 * here is refused.
 *
 * Patterns are compiled as JavaScript RegExp (ERE-like, same as `grep`), which is a
 * deliberate deviation from GNU sed's default BRE: (, ), +, ?, | are special without
 * backslashes. -E / -r are accepted as no-ops.
 *
 * Not supported: a/i/c (append/insert/change), y transliterate (use `tr`), q,
 * w/r file I/O, labels/branches, hold space, and BRE emulation.
 */

import { basename, dirname, join, resolve } from '@std/path';
import { NODE_TYPE_FILE } from '../../../../vfs/types/file.ts';
import type { Command } from '../../command.ts';
import { operands } from '../../input.ts';
import { signalExitCode } from '../../signal.ts';
import { CmdReturn } from '../../types.ts';

type Address =
  | { kind: 'line'; n: number }
  | { kind: 'last' }
  | { kind: 'regex'; re: RegExp };

type AddrSpec =
  | { type: 'none' }
  | { type: 'one'; addr: Address }
  | { type: 'range'; start: Address; end: Address };

type ReplToken =
  | { t: 'lit'; s: string }
  | { t: 'group'; n: number }
  | { t: 'whole' };

type SubOp = {
  cmd: 's';
  re: RegExp; // always carries the 'g' flag; iteration is controlled manually
  replacement: ReplToken[];
  global: boolean;
  nth: number;
  print: boolean;
};

type Op = SubOp | { cmd: 'p' } | { cmd: 'd' };

type ScriptCommand = {
  addr: AddrSpec;
  negate: boolean;
  op: Op;
  inRange?: boolean;
};

/** Parse a full sed script into an ordered list of commands. Throws on malformed input. */
function parseScript(src: string): ScriptCommand[] {
  const cmds: ScriptCommand[] = [];
  const n = src.length;
  let i = 0;

  const isSep = (c: string) => c === ';' || c === '\n' || c === '\r' || c === ' ' || c === '\t';
  const skipSep = () => {
    while (i < n && isSep(src[i])) i++;
  };
  const skipSpace = () => {
    while (i < n && (src[i] === ' ' || src[i] === '\t')) i++;
  };

  const parseAddress = (): Address | null => {
    const c = src[i];
    if (c === '$') {
      i++;
      return { kind: 'last' };
    }
    if (c >= '0' && c <= '9') {
      let num = '';
      while (i < n && src[i] >= '0' && src[i] <= '9') num += src[i++];
      return { kind: 'line', n: parseInt(num, 10) };
    }
    if (c === '/') {
      i++;
      let pat = '';
      while (i < n && src[i] !== '/') {
        if (src[i] === '\\' && i + 1 < n) {
          if (src[i + 1] === '/') pat += '/';
          else pat += src[i] + src[i + 1];
          i += 2;
          continue;
        }
        pat += src[i++];
      }
      if (i >= n) throw new Error('unterminated address regex');
      i++;
      try {
        return { kind: 'regex', re: new RegExp(pat) };
      } catch {
        throw new Error(`invalid regex: ${pat}`);
      }
    }
    return null;
  };

  const parseSubstitute = (): SubOp => {
    const delim = src[i];
    if (delim === undefined || delim === '\\' || delim === '\n') {
      throw new Error("bad delimiter for 's' command");
    }
    i++;

    let patSrc = '';
    while (i < n && src[i] !== delim) {
      if (src[i] === '\\' && i + 1 < n) {
        if (src[i + 1] === delim) patSrc += delim;
        else patSrc += src[i] + src[i + 1];
        i += 2;
        continue;
      }
      patSrc += src[i++];
    }
    if (i >= n) throw new Error("unterminated 's' command");
    i++;

    const replacement: ReplToken[] = [];
    let lit = '';
    const flush = () => {
      if (lit) {
        replacement.push({ t: 'lit', s: lit });
        lit = '';
      }
    };
    while (i < n && src[i] !== delim) {
      const ch = src[i];
      if (ch === '\\' && i + 1 < n) {
        const nx = src[i + 1];
        if (nx === delim) lit += delim;
        else if (nx >= '1' && nx <= '9') {
          flush();
          replacement.push({ t: 'group', n: nx.charCodeAt(0) - 48 });
        } else if (nx === 'n') lit += '\n';
        else if (nx === 't') lit += '\t';
        else if (nx === 'r') lit += '\r';
        else lit += nx; // \&, \\, and any other escape become the literal char
        i += 2;
        continue;
      }
      if (ch === '&') {
        flush();
        replacement.push({ t: 'whole' });
        i++;
        continue;
      }
      lit += ch;
      i++;
    }
    if (i >= n) throw new Error("unterminated 's' command");
    flush();
    i++;

    let global = false;
    let ignoreCase = false;
    let multiline = false;
    let print = false;
    let nth = 0;
    loop: while (i < n) {
      const f = src[i];
      switch (f) {
        case 'g':
          global = true;
          i++;
          break;
        case 'p':
          print = true;
          i++;
          break;
        case 'i':
        case 'I':
          ignoreCase = true;
          i++;
          break;
        case 'm':
        case 'M':
          multiline = true;
          i++;
          break;
        default:
          if (f >= '0' && f <= '9') {
            let num = '';
            while (i < n && src[i] >= '0' && src[i] <= '9') num += src[i++];
            nth = parseInt(num, 10);
          } else {
            break loop;
          }
      }
    }
    if (nth === 0) nth = 1;

    let reFlags = 'g';
    if (ignoreCase) reFlags += 'i';
    if (multiline) reFlags += 'm';
    let re: RegExp;
    try {
      re = new RegExp(patSrc, reFlags);
    } catch {
      throw new Error(`invalid regex: ${patSrc}`);
    }
    return { cmd: 's', re, replacement, global, nth, print };
  };

  while (true) {
    skipSep();
    if (i >= n) break;

    const addr1 = parseAddress();
    let addr: AddrSpec;
    if (addr1 === null) {
      addr = { type: 'none' };
    } else if (src[i] === ',') {
      i++;
      const addr2 = parseAddress();
      if (addr2 === null) throw new Error("expected address after ','");
      addr = { type: 'range', start: addr1, end: addr2 };
    } else {
      addr = { type: 'one', addr: addr1 };
    }

    skipSpace();
    let negate = false;
    while (src[i] === '!') {
      negate = !negate;
      i++;
      skipSpace();
    }

    const cmdChar = src[i];
    if (cmdChar === undefined) throw new Error('missing command');
    i++;

    if (cmdChar === 's') cmds.push({ addr, negate, op: parseSubstitute() });
    else if (cmdChar === 'p') cmds.push({ addr, negate, op: { cmd: 'p' } });
    else if (cmdChar === 'd') cmds.push({ addr, negate, op: { cmd: 'd' } });
    else throw new Error(`unknown command: '${cmdChar}'`);
  }

  return cmds;
}

function buildReplacement(tokens: ReplToken[], m: RegExpExecArray): string {
  let out = '';
  for (const tok of tokens) {
    if (tok.t === 'lit') out += tok.s;
    else if (tok.t === 'whole') out += m[0];
    else out += m[tok.n] ?? '';
  }
  return out;
}

/** Apply a substitution to a single line, honoring global / Nth semantics. */
function applySub(op: SubOp, line: string): { text: string; changed: boolean } {
  const re = op.re;
  re.lastIndex = 0;
  let result = '';
  let last = 0;
  let count = 0;
  let changed = false;
  let m: RegExpExecArray | null;

  while ((m = re.exec(line)) !== null) {
    count++;
    const replaceThis = op.global ? count >= op.nth : count === op.nth;
    if (replaceThis) {
      result += line.slice(last, m.index);
      result += buildReplacement(op.replacement, m);
      last = m.index + m[0].length;
      changed = true;
    }
    if (m[0].length === 0) re.lastIndex++; // guard against zero-width match loops
    if (!op.global && count >= op.nth) break;
  }

  result += line.slice(last);
  return { text: result, changed };
}

function matchAddress(a: Address, lineNo: number, line: string, lastLineNo: number): boolean {
  switch (a.kind) {
    case 'line':
      return lineNo === a.n;
    case 'last':
      return lineNo === lastLineNo;
    case 'regex':
      return a.re.test(line);
  }
}

/** Decide whether a command applies to the current line, updating range state. */
function isActive(c: ScriptCommand, lineNo: number, line: string, lastLineNo: number): boolean {
  let active: boolean;
  const spec = c.addr;
  if (spec.type === 'none') {
    active = true;
  } else if (spec.type === 'one') {
    active = matchAddress(spec.addr, lineNo, line, lastLineNo);
  } else if (!c.inRange) {
    if (matchAddress(spec.start, lineNo, line, lastLineNo)) {
      c.inRange = true;
      active = true;
      // an end line number at or before the start collapses the range to one line
      if (spec.end.kind === 'line' && spec.end.n <= lineNo) c.inRange = false;
    } else {
      active = false;
    }
  } else {
    active = true;
    if (matchAddress(spec.end, lineNo, line, lastLineNo)) c.inRange = false;
  }
  return c.negate ? !active : active;
}

/** Run the script over one stream of lines: the lines it prints, and whether the last of them came from the last line read. */
function runScript(commands: ScriptCommand[], lines: string[], suppress: boolean): { output: string[]; endsWithLast: boolean } {
  for (const c of commands) c.inRange = false;
  const lastLineNo = lines.length;
  const output: string[] = [];
  let beforeLast = 0;

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    let pattern = lines[idx];
    let deleted = false;
    beforeLast = output.length;

    for (const c of commands) {
      if (!isActive(c, lineNo, pattern, lastLineNo)) continue;
      const op = c.op;
      if (op.cmd === 'd') {
        deleted = true;
        break;
      } else if (op.cmd === 'p') {
        output.push(pattern);
      } else {
        const { text, changed } = applySub(op, pattern);
        pattern = text;
        if (changed && op.print) output.push(pattern);
      }
    }

    if (!deleted && !suppress) output.push(pattern);
  }

  return { output, endsWithLast: output.length > beforeLast };
}

/** The script run over a file's whole text. A last line without a newline is printed without one. */
function editText(commands: ScriptCommand[], text: string, suppress: boolean): string {
  const lines = text.split('\n');
  const unterminated = lines.at(-1) !== '';
  if (!unterminated) lines.pop();
  const { output, endsWithLast } = runScript(commands, lines, suppress);
  if (output.length === 0) return '';
  return output.join('\n') + (unterminated && endsWithLast ? '' : '\n');
}

type SedOptions = {
  suppress: boolean;
  /** The -e scripts, in order. */
  scripts: string[];
  /** Given by -i: the backup suffix, or `''` for no backup. */
  inPlace?: string;
  operands: string[];
};

/** Read sed's arguments. Throws on an option it does not have, naming it. */
function parseOptions(argv: string[]): SedOptions {
  const opts: SedOptions = { suppress: false, scripts: [], operands: [] };
  const args = [...argv];
  const script = (attached: string | undefined, option: string) => {
    const text = attached ?? args.shift();
    if (text === undefined) throw new Error(`option '${option}' requires an argument`);
    opts.scripts.push(text);
  };

  while (args.length > 0) {
    const arg = args.shift()!;
    if (arg === '--') {
      opts.operands.push(...args);
      break;
    }
    if (!arg.startsWith('-') || arg === '-') {
      opts.operands.push(arg);
      continue;
    }

    if (arg.startsWith('--')) {
      const [, name, value] = /^(--[^=]*)(?:=([^]*))?$/.exec(arg)!;
      if (name === '--in-place') opts.inPlace = value ?? '';
      else if (name === '--expression') script(value, name);
      else if (value === undefined && (name === '--quiet' || name === '--silent')) opts.suppress = true;
      else if (value !== undefined || name !== '--regexp-extended') throw new Error(`unknown option '${arg}'`);
      continue;
    }

    // Short options, bundled; -e and -i take what is left of the word.
    for (let i = 1; i < arg.length; i++) {
      const rest = arg.slice(i + 1);
      if (arg[i] === 'n') opts.suppress = true;
      else if (arg[i] === 'e') {
        script(rest || undefined, '-e');
        break;
      } else if (arg[i] === 'i') {
        opts.inPlace = rest;
        break;
      } else if (arg[i] !== 'E' && arg[i] !== 'r') throw new Error(`unknown option '-${arg[i]}'`);
    }
  }

  if (opts.inPlace && /[/*]/.test(opts.inPlace)) throw new Error(`backup suffix '${opts.inPlace}' cannot hold '/' or '*'`);
  return opts;
}

/** Edit one FILE in place, first copying it to its name and `suffix` when there is one. */
async function editFile(cmd: Command, file: string, commands: ScriptCommand[], suppress: boolean, suffix: string): Promise<void> {
  if (file === '-') throw new Error('stdin cannot be edited in place');
  const { vfs } = cmd.sys;
  const path = resolve(cmd.cwd, file);

  await vfs.rewrite(cmd.access, path, async (text) => {
    // Bytes that are not UTF-8 arrive as U+FFFD, and writing the text back would lose them.
    if (text.includes('\uFFFD')) throw new Error('not edited, as it is not all UTF-8 text');
    const edited = editText(commands, text, suppress);

    if (suffix) {
      const folder = dirname(path);
      const name = basename(path) + suffix;
      const backup = join(folder, name);
      if (await vfs.exists(cmd.access, backup, { follow: false }) && (await vfs.get(cmd.access, backup, { follow: false })).type !== NODE_TYPE_FILE) {
        throw new Error(`cannot keep the original as '${name}', which is not a file`);
      }
      // Through a softlink, the content of its target.
      const { absPath } = await vfs.resolvePath(cmd.access, path);
      await vfs.copy(cmd.access, absPath, folder, name, { overwrite: true });
    }
    return edited;
  });
}

export const sed = async (cmd: Command): CmdReturn => {
  let opts: SedOptions;
  let commands: ScriptCommand[];
  let files: string[];
  try {
    opts = parseOptions(cmd.args);
    files = opts.operands;
    if (opts.scripts.length === 0) {
      if (files.length === 0) throw new Error('no script specified');
      opts.scripts.push(files[0]);
      files = files.slice(1);
    }
    commands = parseScript(opts.scripts.join('\n'));
    if (opts.inPlace !== undefined && files.length === 0) throw new Error('-i needs a file to edit');
  } catch (error) {
    await cmd.writeError(`sed: ${(error as Error).message}\n`);
    return 2;
  }

  if (opts.inPlace !== undefined) {
    let exitCode = 0;
    for (const file of files) {
      if (cmd.interrupted) return signalExitCode(cmd.signal ?? 'SIGINT');
      try {
        await editFile(cmd, file, commands, opts.suppress, opts.inPlace);
      } catch (error) {
        await cmd.writeError(`sed: ${file}: ${error instanceof Error ? error.message : String(error)}\n`);
        exitCode = 2;
      }
    }
    return exitCode;
  }

  // The FILEs are one stream of lines; each file's last line ends with it, newline or not.
  const inputs = operands(cmd, files, { stopAtError: true });
  const lines: string[] = [];
  for await (const input of inputs) {
    for await (const line of input.lines()) lines.push(line);
  }
  if (cmd.interrupted) return signalExitCode(cmd.signal ?? 'SIGINT');
  if (inputs.failed) return 2;

  for (const line of runScript(commands, lines, opts.suppress).output) {
    await cmd.write(`${line}\n`);
  }

  return 0;
};

sed.spec = {
  name: 'sed',
  effect: 'read' as const,
  json: false,
  description: 'Stream editor for filtering and transforming text',
  args: [
    {
      name: 'SCRIPT',
      type: 'string' as const,
      description: 'sed script (e.g. s/foo/bar/g); omit when using -e',
    },
    {
      name: 'FILE',
      type: 'path' as const,
      description: 'files to process (reads from stdin if omitted)',
      variadic: true,
    },
  ],
  flags: [
    { name: 'n', type: 'bool' as const, description: 'suppress automatic printing of pattern space' },
    { name: 'e', type: 'string' as const, description: 'add the script to the commands to be executed (repeatable)' },
    { name: 'E', type: 'bool' as const, description: 'use extended regular expressions (patterns are JS regex)' },
    { name: 'r', type: 'bool' as const, description: 'alias for -E' },
    {
      name: 'i',
      type: 'bool' as const,
      writes: true,
      description: 'edit each FILE in place instead of printing it; a suffix attached to it (-i.bak) keeps the original under its name and that suffix',
    },
  ],
  examples: [
    "sed -n '/christmas/p' ~/notes.md",
    "sed -i 's/Exempel/Exempelsson/g' ~/notes.md",
    "sed -i.bak '/^#/d' ~/list.txt",
  ],
};
