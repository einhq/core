/**
 * Devices in search on a booted EiN: `search` and `completion-entity` find a device by its label or
 * its name, for those who may see it, and list devices by label.
 */

import { assertEquals } from '@std/assert';
import type { EntityCompleteResult, SearchProviderResponse, SearchResponse } from '../../../../lib/api/mod.ts';
import { createTestContext } from '../../../../testing/mod.ts';

const testCtx = createTestContext({ boot: true });

Deno.test({ name: 'search finds devices', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  await testCtx.setup();
  const admin = await testCtx.server.createShellClient();
  await admin.execString("device-create 'Hall plug' --driver tracker && device-create 'Attic lamp' --driver tracker && device-create 'Boat' --driver tracker");
  await admin.execString("device-label boat 'Zara'");
  await admin.execString('user-create bo && user-passwd bo --new-password hunter2');
  const bo = await testCtx.server.createShellClient({ username: 'bo', password: 'hunter2' });

  const found = (answer: SearchResponse) => answer.results.map((hit) => [hit.kind, hit.name, hit.path]);

  try {
    await t.step('by a word of its label, with or without the kind', async () => {
      const plug = [['device', 'Hall plug', '/dev/hall-plug']];
      assertEquals(found(await admin.execJson<SearchResponse>('search hall --kind device')), plug);
      assertEquals(found(await admin.execJson<SearchResponse>('search hall plug')), plug);
    });

    await t.step('by words of its label with others between them', async () => {
      await admin.execString("device-create 'Kitchen wall plug' --driver tracker");
      assertEquals(found(await admin.execJson<SearchResponse>('search kitchen plug --kind device')), [['device', 'Kitchen wall plug', '/dev/kitchen-wall-plug']]);
      assertEquals(found(await admin.execJson<SearchResponse>('search kitchen lamp --kind device')), []);
    });

    await t.step('by its name under /dev once its label is another', async () => {
      assertEquals(found(await admin.execJson<SearchResponse>('search boat --kind device')), [['device', 'Zara', '/dev/boat']]);
    });

    await t.step('the kind alone lists them by label', async () => {
      const names = found(await admin.execJson<SearchResponse>('search --kind device')).map(([, name]) => name);
      const mine = names.filter((name) => ['Hall plug', 'Attic lamp', 'Zara'].includes(name!));
      assertEquals(mine, ['Attic lamp', 'Hall plug', 'Zara']);
    });

    await t.step('an @ completes its label and its name, the best match first', async () => {
      const complete = async (query: string) =>
        (await admin.execJson<EntityCompleteResult>(`completion-entity ${query} --kind device`)).results.map((hit) => [hit.name, hit.path]);
      assertEquals((await complete('hall-plug'))[0], ['Hall plug', '/dev/hall-plug']);
      assertEquals((await complete('zara'))[0], ['Zara', '/dev/boat']);
    });

    await t.step('not for someone it is not shared with', async () => {
      assertEquals(found(await bo.execJson<SearchResponse>('search hall --kind device')), []);
      assertEquals((await bo.execJson<SearchProviderResponse>('search-device hall')).results, []);
      assertEquals((await bo.execJson<EntityCompleteResult>('completion-entity hall --kind device')).results, []);
    });
  } finally {
    await testCtx.teardown();
  }
});
