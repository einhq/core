/**
 * A test at a time of its own: in a time zone, and with the clock standing where the test says.
 */

import { SYSTEM_TIME_ZONE } from '../lib/datetime/mod.ts';

/** Set in the process a `testInZone` test runs itself in. */
const IN_ZONE = 'EIN_TEST_IN_ZONE';

/**
 * A test that runs with `TZ` set to `zone`, an IANA id. A process has one zone from its start to its end,
 * so in any other the test runs itself in a process of its own. `file` is the test's `import.meta.url`,
 * and `name` is in no other test's name there.
 */
export const testInZone = (file: string, zone: string, name: string, run: () => Promise<void>): void =>
  Deno.test({
    name,
    sanitizeResources: false,
    sanitizeOps: false,
    fn: async () => {
      if (SYSTEM_TIME_ZONE === zone) return await run();
      if (Deno.env.get(IN_ZONE)) throw new Error(`the zone is ${SYSTEM_TIME_ZONE} with TZ=${zone}: name it by that id`);
      const { success, stdout, stderr } = await new Deno.Command(Deno.execPath(), {
        args: ['test', '--allow-all', '--no-check', '--filter', name, file],
        env: { TZ: zone, NO_COLOR: '1', [IN_ZONE]: '1' },
      }).output();
      const said = new TextDecoder().decode(stdout) + new TextDecoder().decode(stderr);
      if (!success || !/\b1 passed/.test(said)) throw new Error(`in ${zone}: ${said}`);
    },
  });

/** `run` with the clock going from `iso` on, for all code in this thread; timers run as they do. */
export const atClock = async <T>(iso: string, run: () => Promise<T>): Promise<T> => {
  const Real = globalThis.Date;
  const shift = Real.parse(iso) - Real.now();
  globalThis.Date = new Proxy(Real, {
    construct: (target, args, self) => Reflect.construct(target, args.length === 0 ? [target.now() + shift] : args, self),
    get: (target, key, self) => key === 'now' ? () => target.now() + shift : Reflect.get(target, key, self),
  });
  try {
    return await run();
  } finally {
    globalThis.Date = Real;
  }
};
