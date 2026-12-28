import { shq } from '../../../../lib/shell-quote/mod.ts';
import { pathMoveLines, readPathMoves } from '../../../../lib/path-moves/mod.ts';
import type { PathMovedAnswer } from '../../../../lib/api/node.ts';
import { commandsNamed } from '../../../shell/command-lookup.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';

/** What a module's command that follows moved nodes is called, its own name after the dash. */
const MOVED_PREFIX = 'moved-';

/** The longest one of them may take. */
const TIMEOUT_MS = 10 * 60_000;

/**
 * Have each `moved-*` command on `PATH` write the new paths of moved nodes in what its module keeps by
 * path in text, one after the other. What one says on stderr is passed on: what a person has to
 * change. One that fails stops none of the others.
 */
export const pathMoved = async (cmd: Command): CmdReturn => {
  const answer: PathMovedAnswer = { ok: true, followed: [], warnings: [] };
  const warn = async (line: string) => {
    answer.warnings.push(line);
    await cmd.writeError(`${line}\n`);
  };

  let moves;
  try {
    moves = await readPathMoves(cmd);
  } catch (error) {
    await cmd.writeError(`path-moved: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }

  const again = (command: string) => moves.length === 1 ? `; run it again with: ${command} ${shq(moves[0].from)} ${shq(moves[0].to)}` : '';
  for (const command of moves.length > 0 ? await commandsNamed(cmd.sys.vfs, cmd.access, cmd.env.PATH ?? '', MOVED_PREFIX) : []) {
    const run = await cmd.execute(`${command} -`, { stdin: pathMoveLines(moves), timeoutMs: TIMEOUT_MS });
    const said = run.stderr.split('\n').map((line) => line.trim()).filter(Boolean);
    if (run.code === 0) {
      answer.followed.push(command.slice(MOVED_PREFIX.length));
      for (const line of said) await warn(line);
    } else {
      answer.ok = false;
      await warn(`warning: ${command} failed: ${said.join('; ') || (run.timedOut ? 'it took too long' : `exit ${run.code}`)}${again(command)}`);
    }
  }

  if (cmd.json) await cmd.writeJSON(answer satisfies PathMovedAnswer);
  else for (const name of answer.followed) await cmd.writeLn(name);
  return answer.ok ? 0 : 1;
};

pathMoved.spec = {
  name: 'path-moved',
  admin: true,
  effect: 'write' as const,
  description:
    "Have what people wrote into files by path, such as a dashboard's cards and an automation's folders, follow a node that was moved: each module's moved-* command writes the new path in its own files. The path-follower service runs it after every move; run it yourself for one made while that was stopped or before EiN did this. A path that still leads somewhere is left as it is",
  args: [
    { name: 'from', type: 'string' as const, description: 'the path the node had; or - to read moves from stdin, a line of JSON for each: {"from": "…", "to": "…"}' },
    { name: 'to', type: 'string' as const, optional: true, description: 'the path it has now' },
  ],
  flags: [],
  examples: ['path-moved /archive/albums/Sommar_2020 /archive/albums/Sommaren_I_Exempelby'],
  returns: 'PathMovedAnswer: followed, the modules whose command ran, and warnings, what they said and which of them failed.',
};
