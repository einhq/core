/**
 * A few matches spread evenly over an answer, in its order, instead of its first ones: what a long
 * album, or a camera's years, looks like at a glance (`search --spread`).
 */

import type { Candidate } from './sources.ts';

/** How many matches of one stretch are looked at for one that passes the filters. */
const TRIES = 16;

/** The places from `from` up to `to`, the middle one first and then outwards. */
const fromTheMiddle = (from: number, to: number): number[] => {
  const middle = Math.floor((from + to) / 2);
  const places = [middle];
  for (let step = 1; places.length < Math.min(TRIES, to - from); step++) {
    if (middle + step < to) places.push(middle + step);
    if (middle - step >= from) places.push(middle - step);
  }
  return places.slice(0, TRIES);
};

/**
 * `n` of `items` that pass, one from each of as many equal stretches, the nearest its middle. Fewer
 * when there are fewer, or when nothing near a stretch's middle passes. `load` is given each batch
 * of items before they are tested, so that their nodes are read at once.
 */
export const spreadOver = async (
  items: readonly Candidate[],
  n: number,
  passes: (candidate: Candidate) => Promise<boolean>,
  load: (candidates: Candidate[]) => Promise<void>,
): Promise<Candidate[]> => {
  const count = Math.min(n, items.length);
  const stretches = Array.from({ length: count }, (_, at) => ({
    places: fromTheMiddle(Math.floor(at * items.length / count), Math.floor((at + 1) * items.length / count)),
    found: undefined as Candidate | undefined,
  }));

  for (let round = 0; round < TRIES; round++) {
    const open = stretches.filter((stretch) => !stretch.found && round < stretch.places.length);
    if (open.length === 0) break;
    await load(open.map((stretch) => items[stretch.places[round]]));
    for (const stretch of open) {
      const candidate = items[stretch.places[round]];
      if (await passes(candidate)) stretch.found = candidate;
    }
  }

  // Two members of a stack are both shown as its front.
  const shown = new Set<string>();
  return stretches.flatMap(({ found }) => {
    if (!found || shown.has(found.path)) return [];
    shown.add(found.path);
    return [found];
  });
};

/**
 * Which days to read, and how many matches of each, for `n` spread evenly over what the days hold,
 * in the days' order: how the same is had of a list that is not in memory, only counted.
 */
export const spreadOverDays = (days: readonly { day: string; count: number }[], n: number): { day: string; take: number }[] => {
  const total = days.reduce((sum, { count }) => sum + count, 0);
  const count = Math.min(n, total);
  const picked: { day: string; take: number }[] = [];
  let at = 0;
  let before = 0;
  for (const { day, count: held } of days) {
    let take = 0;
    // The middle of each stretch that falls on this day.
    while (at < count && Math.floor((at + 0.5) * total / count) < before + held) {
      take++;
      at++;
    }
    if (take > 0) picked.push({ day, take });
    before += held;
  }
  return picked;
};
