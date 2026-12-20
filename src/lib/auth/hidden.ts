/**
 * Seeing hidden nodes (`MODE_HIDDEN`, EIN-2119): off in every sign-in until its account enters its
 * password again (`hidden on`), when its access gets `seesHidden`. What is here changes an access
 * accordingly, and keeps what a session reads only because it sees hidden things, node sockets and
 * responses, so that hiding them again (`hidden off`), signing in or out, or ending the session
 * ends them.
 */

import type { Access } from '../access/types.ts';

/** `access` seeing hidden nodes. */
export const withHiddenShown = (access: Access): Access => ({ ...access, seesHidden: true });

/** `access` not seeing hidden nodes: what a screen, a link or work done for everyone reads as. */
export const withoutHidden = (access: Access): Access => {
  if (access.seesHidden !== true) return access;
  const { seesHidden: _, ...rest } = access;
  return rest;
};

/** What a session reads only because it sees hidden nodes: ended with `end` when it stops. */
type Hold = { end: (reason: string) => void };

const holds = new Map<string, Set<Hold>>();

/** Why a hold ends. */
const HIDDEN_OFF = 'hidden things were hidden again';

/**
 * Keep something the session at `sessionPath` reads only because it sees hidden nodes — a node
 * socket, a download, a stream — so that `end` stops it when the session hides them again or signs
 * out. Returns what lets it go, once it has ended by itself.
 */
export const holdThroughHidden = (sessionPath: string, end: (reason: string) => void): () => void => {
  const hold: Hold = { end };
  const held = holds.get(sessionPath) ?? new Set();
  held.add(hold);
  holds.set(sessionPath, held);
  return () => {
    held.delete(hold);
    if (held.size === 0 && holds.get(sessionPath) === held) holds.delete(sessionPath);
  };
};

/**
 * `holdThroughHidden` as an `AbortSignal`, for a response body: aborted, with `HIDDEN_OFF` as its
 * reason, when the hold ends. `release` lets the hold go.
 */
export const hiddenSignal = (sessionPath: string): { signal: AbortSignal; release: () => void } => {
  const controller = new AbortController();
  const release = holdThroughHidden(sessionPath, (reason) => controller.abort(new Error(reason)));
  return { signal: controller.signal, release };
};

/** End what the session at `sessionPath` holds because it sees hidden nodes. Returns how many. */
export const endHiddenHolds = (sessionPath: string): number => {
  let ended = 0;
  for (const hold of [...holds.get(sessionPath) ?? []]) {
    hold.end(HIDDEN_OFF);
    ended++;
  }
  return ended;
};
