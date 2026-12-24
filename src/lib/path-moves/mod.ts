/**
 * Paths a person wrote into a file, followed to where the nodes they name have been moved. A softlink
 * is re-pointed with the move itself; text is not, so whoever keeps paths in text ships a `moved-<x>`
 * command, which `path-moved` runs with the moves made (`docs/architecture/module-manifest.md`).
 */

import { ADMIN_ACCESS } from '../access/constants.ts';
import type { Command } from '../../client/mod.ts';

/** A node that was moved, with all under it: the path it had and the one it got. */
export type PathMove = { from: string; to: string };

/** Where what was at `path` is once `moves` are made, one after the other. */
const pathAfter = (path: string, moves: PathMove[]): string => {
  let at = path;
  for (const { from, to } of moves) if (at === from || at.startsWith(`${from}/`)) at = `${to}${at.slice(from.length)}`;
  return at;
};

/**
 * Those of `paths` that `moves` took along, each with the path it has now. One that leads somewhere
 * still is left out: something else has been put there since, as a program does that saves a file by
 * moving the old one aside, or the move was undone.
 */
export const followMoves = async (vfs: Command['sys']['vfs'], paths: Iterable<string>, moves: PathMove[]): Promise<Map<string, string>> => {
  const followed = new Map<string, string>();
  for (const path of new Set(paths)) {
    const now = pathAfter(path, moves);
    if (now !== path && !(await vfs.exists(ADMIN_ACCESS, path))) followed.set(path, now);
  }
  return followed;
};

/** A path as a move names it: absolute, not the root, and without a slash at its end. */
const isMovable = (path: unknown): path is string => typeof path === 'string' && /^\/.*[^/]$/s.test(path);

/**
 * The moves a `moved-<x>` command is run with: `<from> <to>`, or with `-` a line of JSON on stdin for
 * each, `{"from": …, "to": …}`, in the order they were made. Throws, saying how, for anything else.
 */
export const readPathMoves = async (cmd: Pick<Command, 'args' | 'stdin'>): Promise<PathMove[]> => {
  const flag = cmd.args.find((arg) => arg.startsWith('-') && arg !== '-');
  if (flag !== undefined) throw new Error(`unknown flag ${flag}`);
  const moves: unknown[] = [];
  if (cmd.args.length === 1 && cmd.args[0] === '-') {
    for await (const line of cmd.stdin.lines()) if (line.trim()) moves.push(JSON.parse(line));
  } else if (cmd.args.length === 2) moves.push({ from: cmd.args[0], to: cmd.args[1] });
  else throw new Error('give the old path and the new one, or - to read moves from stdin');
  return moves.map((move) => {
    const { from, to } = (move ?? {}) as Partial<PathMove>;
    if (!isMovable(from) || !isMovable(to)) throw new Error(`not a move from one whole path to another: ${JSON.stringify(move)}`);
    return { from, to };
  });
};

/** `moves` as `readPathMoves` reads them from stdin. */
export const pathMoveLines = (moves: PathMove[]): string => moves.map(({ from, to }) => `${JSON.stringify({ from, to })}\n`).join('');
