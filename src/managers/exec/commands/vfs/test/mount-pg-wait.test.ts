/**
 * `mount --wait <seconds> <path> pg …`: tried again while PostgreSQL is away, and not for an answer
 * from it. The last case needs PostgreSQL and is gated by EIN_TEST_PG.
 */

import { assertEquals, assertStringIncludes } from '@std/assert';
import type { Pool } from 'pg';
import { SystemTestHarness } from '../../../../../testing/mod.ts';
import { pgTest, pgTestContext } from '../../../../../testing/gates.ts';

const coded = (code: string, message: string) => Object.assign(new Error(message), { code });
const AWAY = coded('57P01', 'terminating connection due to administrator command');

/**
 * Runs `mount` on a pool whose connections fail with `errors` in turn, the last one repeated when
 * there is no `pool`; those of `pool` come where `errors` has `undefined` and after them.
 */
const mountOn = async (errors: (Error | undefined)[], wait: string, pool?: Pool, name = 'root') => {
  const harness = new SystemTestHarness({ ssh: false });
  const files = await Deno.makeTempDir({ prefix: 'ein-mount-pg-' });
  let connects = 0;
  const failing = {
    connect: () => {
      const error = pool ? errors[connects] : errors[Math.min(connects, errors.length - 1)];
      connects++;
      return error ? Promise.reject(error) : pool!.connect();
    },
    query: (...args: unknown[]) => (pool!.query as (...args: unknown[]) => unknown)(...args),
  };
  try {
    const { cem, shell } = await harness.start();
    Object.assign((cem as unknown as { config: object }).config, { pgPool: failing, pgListenPool: pool });
    const result = await shell.runAndCapture(`mount ${wait} /mnt/db pg "name=${name},filesPath=${files}" && ls -d /mnt/db`);
    return { ...result, connects };
  } finally {
    await harness.stop();
    await Deno.remove(files, { recursive: true });
  }
};

Deno.test({ name: 'mount --wait', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  await t.step('without it an outage fails the mount at once', async () => {
    const { code, stderr, connects } = await mountOn([AWAY], '');
    assertEquals([code, connects], [1, 1]);
    assertStringIncludes(stderr, AWAY.message);
  });

  await t.step('an outage is tried again, an answer is not', async () => {
    const { code, stderr, connects } = await mountOn([AWAY, coded('42501', 'permission denied for schema public')], '--wait 3600');
    assertEquals([code, connects], [1, 2]);
    assertStringIncludes(stderr, `cannot mount '/mnt/db': permission denied for schema public`);
  });

  await t.step('the outage is the error once the time is up', async () => {
    const { code, stderr, connects } = await mountOn([AWAY], '--wait 1.5');
    assertEquals([code, connects], [1, 2]);
    assertStringIncludes(stderr, `cannot mount '/mnt/db': ${AWAY.message}`);
  });

  await t.step('a wait that is no number is refused', async () => {
    const { code, connects } = await mountOn([AWAY], '--wait soon');
    assertEquals([code, connects], [1, 0]);
  });
});

pgTest('mount --wait mounts once PostgreSQL answers, lost before or midway', async () => {
  const ctx = pgTestContext();
  try {
    const { code, stdout, stderr } = await mountOn([AWAY, ...Array(6).fill(undefined), AWAY, undefined, undefined, AWAY], '--wait 3600', ctx.pool, ctx.prefix);
    assertEquals(code, 0, stderr);
    assertStringIncludes(stdout, `mounted pg at '/mnt/db'`);
  } finally {
    await ctx.teardown();
  }
});
