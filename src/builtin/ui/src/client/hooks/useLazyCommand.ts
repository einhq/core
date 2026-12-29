import { useCallback, useEffect, useState } from 'react';
import { execCommand } from '../signals/shell-client.ts';

/**
 * A command's answer, asked for only once what shows it nears the screen: `ask` is a `Shelf`'s
 * `onNear`. Asked once more when the command line changes after that. `data` is undefined until
 * the answer to this very command is in, and null when it failed. `null` for a command asks nothing.
 */
export function useLazyCommand<T>(command: string | null): { data: T | null | undefined; ask: () => void } {
  const [asked, setAsked] = useState(false);
  const [answer, setAnswer] = useState<{ command: string; data: T | null }>();

  useEffect(() => {
    if (!asked || command === null) return;
    const run = new AbortController();
    const keep = (data: T | null) => !run.signal.aborted && setAnswer({ command, data });
    execCommand<T>(command, { signal: run.signal }).then(keep, () => keep(null));
    return () => run.abort();
  }, [asked, command]);

  return { data: answer?.command === command ? answer?.data : undefined, ask: useCallback(() => setAsked(true), []) };
}
