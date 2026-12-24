/**
 * Path follower (long-running service command)
 *
 * What names a node by path in text, a dashboard's card or an automation's folder, does not follow
 * the node as a softlink does. This hears of every node that is moved, by whatever moved it, from a
 * durable queue, and has `path-moved` tell the modules, which rewrite their own files.
 *
 * Moves are gathered until none has come for a moment, so that filing a thousand pictures is one
 * run. They are taken off the queue as they are gathered and put back when the service stops before
 * they were passed on.
 */

import { basename, dirname } from '@std/path';
import { ADMIN_ACCESS } from '../../../../lib/access/mod.ts';
import { parseArgs } from '../../../../lib/args/mod.ts';
import { isTrashPath, PATH_FOLLOWER_QUEUE_PATH, QUEUES_PATH } from '../../../../lib/paths.ts';
import { type PathMove, pathMoveLines } from '../../../../lib/path-moves/mod.ts';
import type { ResourceHandleIf } from '../../../../registries/types.ts';
import { NODE_TYPE_DIRECTORY } from '../../../../vfs/types/directory.ts';
import { NODE_TYPE_QUEUE, type QueueAttrs } from '../../../../vfs/types/queue.ts';
import { createLogger } from '../../../logger/mod.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';

const logger = createLogger('path-follower');

/**
 * Moves are passed on once none has come for `QUIET_MS`, or the first has waited `MOST_MS`, or there
 * are `MOST_MOVES`. The quiet is long enough for a program that saves a file by moving the old one
 * aside to have put the new one there, whose path is then left alone.
 */
const QUIET_MS = 5000;
const MOST_MS = 30_000;
const MOST_MOVES = 5000;
/** How often moves are passed on that a module could not follow. Those it has followed it finds nothing of. */
const MOST_TRIES = 3;
/** The pause before the queue is opened again after it could not be read. */
const RETRY_MS = 1000;

const pause = () => new Promise((resolve) => setTimeout(resolve, RETRY_MS));

/** The module commands' `PATH` is read afresh: a module may have been installed since the service started. */
const PASS_ON = '[ -r /etc/bashrc ] && . /etc/bashrc; path-moved -';

/** A move, and when it was made: one put back on the queue comes after later ones. */
type MadeMove = PathMove & { at: number };

/**
 * The move a `moved` event tells of. A node put in a trash has none: what names it keeps the path it
 * comes back to, as the links to it do.
 */
const moveOf = (event: { path?: unknown; fromPath?: unknown; timestamp?: unknown }): MadeMove | undefined => {
  const { path, fromPath, timestamp } = event;
  if (typeof path !== 'string' || typeof fromPath !== 'string' || path === fromPath || isTrashPath(path) || isTrashPath(fromPath)) return undefined;
  return { from: fromPath, to: path, at: Number(timestamp) || 0 };
};

export const pathFollower = async (cmd: Command): CmdReturn => {
  parseArgs(cmd.args);
  const { vfs } = cmd.sys;
  await vfs.ensure(ADMIN_ACCESS, NODE_TYPE_DIRECTORY, dirname(QUEUES_PATH), basename(QUEUES_PATH));
  await vfs.ensure<QueueAttrs>(ADMIN_ACCESS, NODE_TYPE_QUEUE, dirname(PATH_FOLLOWER_QUEUE_PATH), basename(PATH_FOLLOWER_QUEUE_PATH), {
    attrs: { routingKeys: ['system.vfs.*.moved'] },
  });

  const stop = new AbortController();
  cmd.onInterrupt(() => stop.abort());
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const open = () => vfs.open(ADMIN_ACCESS, PATH_FOLLOWER_QUEUE_PATH, { mode: 'r+' });
  await cmd.write('Path follower running\n');

  let gathered: MadeMove[] = [];
  let since = 0;
  let tries = 0;

  const passOn = async (): Promise<void> => {
    gathered.sort((a, b) => a.at - b.at);
    const run = await cmd.execute(PASS_ON, { stdin: pathMoveLines(gathered) });
    // Cut short by the stop: they are put back below.
    if (stop.signal.aborted && run.code !== 0) return;
    for (const line of run.stderr.split('\n')) if (line.trim()) await cmd.write(`${line.trim()}\n`);
    since = Date.now();
    if (run.code !== 0 && ++tries < MOST_TRIES) return;
    gathered = [];
    tries = 0;
  };

  /** Gather and pass on until the stop, or until the queue cannot be read. */
  const follow = async (queue: ResourceHandleIf): Promise<void> => {
    while (!stop.signal.aborted) {
      const left = Math.max(0, Math.min(QUIET_MS, since + MOST_MS - Date.now()));
      const signal = gathered.length > 0 ? AbortSignal.any([stop.signal, AbortSignal.timeout(left)]) : stop.signal;
      const bytes = await queue.read(1, signal);
      if (bytes.length > 0) {
        await queue.write(encoder.encode('ack\n'));
        const move = moveOf(JSON.parse(decoder.decode(bytes)));
        if (move && gathered.push(move) === 1) since = Date.now();
        if (gathered.length === 0 || (gathered.length < MOST_MOVES && Date.now() < since + MOST_MS)) continue;
      }
      if (stop.signal.aborted) return;
      if (gathered.length > 0) await passOn();
      else await pause();
    }
  };

  // What is gathered outlives a queue that cannot be read for a while.
  while (!stop.signal.aborted) {
    let queue: ResourceHandleIf | undefined;
    try {
      queue = await open();
      await follow(queue);
    } catch (error) {
      logger.error('the queue of moves could not be read, trying again', { error, gathered: gathered.length });
      if (!stop.signal.aborted) await pause();
    } finally {
      await queue?.close().catch(() => {});
    }
  }

  cmd.onInterrupt(null);
  if (gathered.length > 0) {
    const events = gathered.map(({ from, to, at }) => `${JSON.stringify({ path: to, fromPath: from, timestamp: at })}\n`).join('');
    try {
      const queue = await open();
      await queue.write(encoder.encode(events)).finally(() => queue.close());
    } catch (error) {
      logger.error('moves were not put back', { error, moves: gathered });
    }
  }

  await cmd.write('Path follower stopped\n');
  return 0;
};

pathFollower.spec = {
  name: 'path-follower',
  admin: true,
  effect: 'write' as const,
  daemon: true,
  json: false,
  description: "Have paths written into files, as a dashboard's cards and an automation's folders are, follow the nodes that are moved (long-running)",
};
