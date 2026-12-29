/** The URL's parameters as the changes of this turn have left them, and as they were before: the router tells of a change a render later. */
let turn: { before: string; now: URLSearchParams } | undefined;

/** `current` with `key` as `value`, and with what else was changed in the same turn; empty drops it. */
export const withParam = (current: URLSearchParams, key: string, value: string): URLSearchParams => {
  const before = current.toString();
  const updated = new URLSearchParams(turn?.before === before ? turn.now : current);
  if (value) updated.set(key, value);
  else updated.delete(key);
  if (!turn) queueMicrotask(() => turn = undefined);
  turn = { before, now: updated };
  return new URLSearchParams(updated);
};
