import { verifyAccess } from '../../../../../lib/access/mod.ts';
import { type Node, type NodeType } from '../../../../../vfs/mod.ts';
import { NODE_TYPE_COMMAND } from '../../../../../vfs/types/command.ts';
import { NODE_TYPE_FILE } from '../../../../../vfs/types/file.ts';
import { Command } from '../../../command.ts';

const EXECUTABLE_NODE_TYPES: NodeType[] = [
  NODE_TYPE_COMMAND,
  NODE_TYPE_FILE,
];

/**
 * Print completion candidates the way every `completion-*` command answers: one
 * per line, a directory with its trailing `/`.
 */
export const printWords = async (cmd: Command, words: string[]): Promise<void> => {
  if (words.length > 0) await cmd.write(`${words.join('\n')}\n`);
};

/** A word as one argument in a command line: single-quoted. */
export const shellQuote = (word: string): string => `'${word.replaceAll("'", "'\\''")}'`;

/**
 * A word as the shell typed it (`$2` and COMP_WORDS of a completion function) as the text it
 * means: backslashes and quotes gone, a quote left open running to the end, as bash's
 * bash_dequote_filename does. Nothing is expanded.
 */
export const dequoteWord = (text: string): string => {
  let out = '';
  let quote = '';

  for (let i = 0; i < text.length; i++) {
    const c = text[i];

    if (quote === "'") {
      if (c === "'") quote = '';
      else out += c;
    } else if (c === '\\') {
      // Inside double quotes a backslash only escapes what is special there
      if (quote === '"' && !'"$`\\\n'.includes(text[i + 1] ?? '')) out += c;
      if (i + 1 < text.length) out += text[++i];
    } else if (quote === '"') {
      if (c === '"') quote = '';
      else out += c;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else {
      out += c;
    }
  }

  return out;
};

/** A command found on PATH, with the directory it was found in. */
type PathCommand = { name: string; node: Node; dir: string };

/** The PATH directories, once each, in the order the shell searches them. */
const pathDirs = (cmd: Command): string[] => [...new Set(cmd.env.PATH.split(':').filter(Boolean))];

/** Whether the user may run `node`. */
const runnable = (cmd: Command, node: Node): boolean => EXECUTABLE_NODE_TYPES.includes(node.type) && verifyAccess(cmd.access, node.props, 'x');

/** Every command on PATH the user may run, by name. A directory is read as the user, who sets PATH. */
export const listCommands = async (cmd: Command): Promise<PathCommand[]> => {
  const entries = (await Promise.all(
    pathDirs(cmd).map(async (dir) => {
      try {
        return (await cmd.sys.vfs.children(cmd.access, dir)).map(({ name, node }) => ({ name, node, dir }));
      } catch {
        // A PATH entry that is not there, or not the user's to read, lists nothing.
        return [];
      }
    }),
  )).flat();

  const completions = entries.filter((e) => runnable(cmd, e.node));

  completions.sort((a, b) => a.name.localeCompare(b.name));

  return completions;
};

/** The command to complete `name` as: the one in the first PATH directory holding one the user may read and run. */
export const findCommand = async (cmd: Command, name: string): Promise<PathCommand | undefined> => {
  if (!name || name.includes('/') || name === '.' || name === '..') return undefined;

  const dirs = pathDirs(cmd);
  const nodes = await Promise.all(dirs.map((dir) => cmd.sys.vfs.get(cmd.access, `${dir}/${name}`).catch(() => undefined)));
  const i = nodes.findIndex((node) => node && runnable(cmd, node));

  return i < 0 ? undefined : { name, node: nodes[i]!, dir: dirs[i] };
};
