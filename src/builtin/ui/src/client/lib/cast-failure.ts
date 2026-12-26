/**
 * Why a page or file could not be made ready for a screen, said to a person: what `stream-page` and
 * `stream-file` wrote names the commands that ran and the path, as a terminal wants it.
 */

/** What was to go to the screen: its title, the paths a failure may name it by, and the group it was shown as, by the name people read. */
type CastAttempt = { title: string; paths: string[]; group?: string };

/** The commands the Web UI runs for a screen: what does not start with one of them is the Web UI's own words. */
const ASKED = /^(?:show-as|stream-file|stream-page): /;

/** A command's name in front of what it says, with the action and flags it ran with: `page-stream start --idle=300: `. */
const COMMAND = /^[a-z][a-z0-9-]*(?: start)?(?: --\S+)*: /;

/** What a command wrote without the commands and paths in front of it. */
const reasonOf = (line: string, paths: string[]): string => {
  let rest = line;
  for (;;) {
    const path = paths.find((each) => rest.startsWith(`${each}: `));
    const next = path ? rest.slice(path.length + 2) : rest.replace(COMMAND, '');
    if (next === rest) return rest;
    rest = next;
  }
};

/**
 * Whether `reason` is how a command says that whoever it ran as does not see what is at `paths`. A
 * path in a folder they may not open is taken for a page there, so it is no file or not a recording.
 */
const isUnseen = (reason: string, paths: string[]): boolean =>
  /^no such file|^Node not found|^Access denied for operation 'r'/.test(reason) || paths.some((path) => reason.startsWith(`${path} is not a recording, a video or a picture`));

export function describeCastFailure(error: unknown, { title, paths, group }: CastAttempt): string {
  const said = error instanceof Error ? error.message : String(error);
  const line = (said.split('\n').find((each) => each.trim()) ?? said).trim();
  if (!ASKED.test(line)) return line;
  const reason = reasonOf(line, paths);
  if (isUnseen(reason, paths)) {
    return group
      ? `“${group}” may not see “${title}”, or it is no longer there. Choose another group under “Show as”.`
      : `You may not see “${title}”, or it is no longer there.`;
  }
  if (/^hidden media is not /.test(reason)) return `“${title}” is hidden, and nothing hidden goes to a screen.`;
  // Words that say nothing without the command they are about.
  if (/^exit \d+$|^command not found|^Access denied for operation/.test(reason)) return `“${title}” could not be made ready for the screen (${line}).`;
  return reason.charAt(0).toUpperCase() + reason.slice(1);
}
