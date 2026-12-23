/**
 * Every command refuses an option it does not have, by name and before it does anything, and takes
 * every option its spec lists.
 *
 * Each is run with all the options of its spec and one that no command has: an answer that names
 * the made-up one alone says both.
 */

import { assertEquals } from '@std/assert';
import { SystemTestHarness } from '../../../../testing/mod.ts';
import type { CmdFlagDef } from '../../spec.ts';
import { COMMAND_NAMES } from '../mod.ts';

const BOGUS = '--no-such-option';

/** What the commands that read their own arguments answer, each in its own words. */
const OWN_WORDS: Record<string, string> = {
  'runas': 'usage: runas <user> <command line>',
  'show-as': 'usage: show-as',
  'config-set': `config set: unknown setting '${BOGUS}'`,
  'config-unset': `config unset: unknown setting '${BOGUS}'`,
  'stream-page': `stream-page: unknown flag ${BOGUS}`,
  'awk': `awk: unknown option ${BOGUS}`,
  'sed': `sed: unknown option '${BOGUS}'`,
  'fold': "fold: invalid option -- '-'",
  'xargs': `xargs: unrecognized option '${BOGUS}'`,
  'sh': `sh: ${BOGUS}: invalid option`,
  'bash': `bash: ${BOGUS}: invalid option`,
  'find': `find: unknown predicate \`${BOGUS}'`,
  'ssh': 'ssh: unknown option -- -',
  'scp': 'scp: unknown option -- -',
  'ssh-copy-id': 'ssh-copy-id: unknown option -- -',
};

const asGiven = ({ name, type }: CmdFlagDef): string => {
  const takesValue = type !== undefined && type !== 'bool';
  return name.length === 1 ? `-${name}${takesValue ? ' 1' : ''}` : `--${name}${takesValue ? '=1' : ''}`;
};

const harness = new SystemTestHarness({ ssh: false, boot: true });

Deno.test({ name: 'a command refuses an option it does not have', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  await harness.start();
  const admin = await harness.createShellClient();

  const answers = async (line: string): Promise<{ success: boolean; error: string }> => {
    const { success, error } = await admin.exec(`${line} < /dev/null`);
    return { success, error: (error ?? '').trim() };
  };

  try {
    for (const { spec: { name, flags = [] } } of COMMAND_NAMES) {
      await t.step(name, async () => {
        const own = OWN_WORDS[name];
        if (own !== undefined) {
          const { success, error } = await answers(`${name} ${BOGUS}`);
          assertEquals({ success, error: error.slice(0, own.length) }, { success: false, error: own });
          return;
        }
        const line = [name, ...flags.map(asGiven), BOGUS].join(' ');
        assertEquals(await answers(line), { success: false, error: `${name}: unknown flag ${BOGUS}` }, line);
      });
    }

    await t.step('the argument after it is not taken as its value', async () => {
      assertEquals(await answers('printf "2\\n" | grep -Q 2'), { success: false, error: 'grep: unknown flag -Q' });
    });

    await t.step('a value given with it is not repeated', async () => {
      assertEquals(await answers('user-passwd admin --new-pasword=secret'), { success: false, error: 'user-passwd: unknown flag --new-pasword' });
    });
  } finally {
    await harness.stop();
  }
});
