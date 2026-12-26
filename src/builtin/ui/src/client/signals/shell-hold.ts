/**
 * What the shell's socket waits for before it opens: a page that is still taking up its cookie,
 * which the socket reads as it opens. Apart from the shell client, whose exports modules are lent.
 */

let hold: Promise<void> | undefined;

/** Have the shell's socket open only once `ready` settles, for a page just loading, whose socket is not there yet. */
export function holdShellClient(ready: Promise<void>): void {
  const over = () => {
    hold = undefined;
  };
  hold = ready.then(over, over);
}

/** What the socket waits for, which never rejects; undefined when it may open. */
export const shellHold = (): Promise<void> | undefined => hold;
