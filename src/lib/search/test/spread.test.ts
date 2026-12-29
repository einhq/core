/**
 * `search --spread <n>`: matches spread evenly over the whole answer, in its order. Over a list in
 * memory (a container) by position, over the store's timeline by its days; what does not pass the
 * filters is stepped past, and what pages or counts an answer is refused with it.
 */

import { assertEquals, assertStringIncludes } from '@std/assert';
import type { SearchResponse } from '../../api/search.ts';
import { ADMIN_ACCESS } from '../../access/mod.ts';
import { captureTime, createTestContext, testCommands } from '../../../testing/mod.ts';
import type { Candidate } from '../sources.ts';
import { spreadOver, spreadOverDays } from '../spread.ts';

const items = (count: number): Candidate[] => Array.from({ length: count }, (_, index) => ({ path: `/${index}`, score: 1, index }));
const picked = async (count: number, n: number, passes: (path: string) => boolean = () => true): Promise<string[]> => {
  const all = items(count);
  return (await spreadOver(all, n, (candidate) => Promise.resolve(passes(candidate.path)), () => Promise.resolve())).map(({ path }) => path);
};

Deno.test('spreadOver takes the middle of each equal stretch, in order', async () => {
  assertEquals(await picked(100, 4), ['/12', '/37', '/62', '/87']);
  assertEquals(await picked(3, 10), ['/0', '/1', '/2']);
  assertEquals(await picked(0, 10), []);
});

Deno.test('spreadOver looks outwards from the middle for one that passes, and leaves a stretch with none', async () => {
  assertEquals(await picked(20, 2, (path) => path !== '/5' && path !== '/15'), ['/6', '/16']);
  assertEquals(await picked(20, 2, (path) => Number(path.slice(1)) >= 10), ['/15']);
});

Deno.test('spreadOver shows a stack once, though two of its members were drawn', async () => {
  const front = await spreadOver(items(4), 4, (candidate) => {
    if (candidate.path !== '/3') candidate.path = '/0';
    return Promise.resolve(true);
  }, () => Promise.resolve());
  assertEquals(front.map(({ path }) => path), ['/0', '/3']);
});

Deno.test('spreadOverDays gives each day its share of the places', () => {
  const days = [{ day: '2001-01-01', count: 1 }, { day: '2001-01-02', count: 97 }, { day: '2001-01-03', count: 2 }];
  assertEquals(spreadOverDays(days, 4), [{ day: '2001-01-02', take: 4 }]);
  assertEquals(spreadOverDays([{ day: 'a', count: 10 }, { day: 'b', count: 10 }], 4), [{ day: 'a', take: 2 }, { day: 'b', take: 2 }]);
  assertEquals(spreadOverDays([{ day: 'a', count: 1 }, { day: 'b', count: 1 }], 10), [{ day: 'a', take: 1 }, { day: 'b', take: 1 }]);
  assertEquals(spreadOverDays([], 10), []);
});

const testCtx = createTestContext({ boot: true });

const names = (response: SearchResponse) => response.results.map((hit) => hit.path.split('/').pop());

Deno.test({ name: 'search --spread, --attrs and --fields cover', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const { vfs } = await testCtx.setup();
  const client = await testCtx.server.createShellClient();
  const cmd = testCommands(client);

  try {
    await cmd.shouldSucceed('mkdir -p /pile');
    for (let day = 1; day <= 9; day++) {
      await cmd.shouldSucceed(`echo x > /pile/${day}.jpg`);
      await vfs.update(ADMIN_ACCESS, `/pile/${day}.jpg`, {
        attrs: { mimetype: day === 5 ? 'text/plain' : 'image/jpeg', ...captureTime(`2001-05-0${day}T10:00:00`), ...(day === 8 ? { duplicate: { kind: 'exact' } } : {}) },
      });
    }

    await t.step('over a container, in the order asked for, stepping past what is not of the kind', async () => {
      assertEquals(names(await client.execJson<SearchResponse>('search --under /pile --kind photo --sort time --spread 3')), ['2.jpg', '6.jpg', '8.jpg']);
      assertEquals(names(await client.execJson<SearchResponse>('search --under /pile --kind photo --sort -time --spread 3')), ['8.jpg', '4.jpg', '2.jpg']);
    });

    await t.step('over the timeline, by its days', async () => {
      const spread = await client.execJson<SearchResponse>('search --kind photo --sort time --spread 4');
      assertEquals(names(spread), ['2.jpg', '4.jpg', '7.jpg', '9.jpg']);
      assertEquals([spread.cursor, spread.truncated], [null, false]);
      assertEquals(names(await client.execJson<SearchResponse>('search --kind photo --spread 4')), ['8.jpg', '6.jpg', '3.jpg', '1.jpg']);
      assertEquals(names(await client.execJson<SearchResponse>('search --kind photo --sort time --spread 50')).length, 8);
    });

    await t.step('not of a page or a count of the answer, nor over what has no order to spread over', async () => {
      const refused = async (flags: string) => (await client.exec(`search --kind photo ${flags}`)).error ?? '';
      assertStringIncludes(await refused('--spread 3 --facets'), '--spread is of the whole answer; not with --facets');
      assertStringIncludes(await refused('--spread 3 --at 2001'), 'not with --at');
      assertStringIncludes(await refused('--spread none'), '--spread takes how many');
      assertStringIncludes((await client.exec('search --kind device --spread 3')).error ?? '', '--spread is over a container');
    });

    await t.step('--attrs answers those a match has, a nested one by its dotted name', async () => {
      const { results } = await client.execJson<SearchResponse>('search --under /pile --sort time --attrs mimetype,duplicate.kind --attrs nothing');
      assertEquals(results.map((hit) => hit.attrs).slice(6), [
        { mimetype: 'image/jpeg' },
        { mimetype: 'image/jpeg', 'duplicate.kind': 'exact' },
        { mimetype: 'image/jpeg' },
      ]);
      assertEquals((await client.execJson<SearchResponse>('search --under /pile')).results[0].attrs, undefined);
      assertStringIncludes((await client.exec("search --under /pile --attrs 'a-b'")).error ?? '', "--attrs 'a-b' is not an attr name");
    });

    await t.step('--fields cover answers the path of the cover of what has one', async () => {
      await cmd.shouldSucceed('device-create lamp --label Lamp');
      await cmd.shouldSucceed('device-create radio --label Radio');
      await cmd.shouldSucceed('ln -s /pile/1.jpg /dev/lamp/coverPhoto');
      const { results } = await client.execJson<SearchResponse>('search --kind device --fields cover');
      const covers = Object.fromEntries(results.map((hit) => [hit.name, hit.cover]));
      assertEquals([covers.Lamp, covers.Radio], ['/pile/1.jpg', undefined]);
    });
  } finally {
    client.close();
    await testCtx.teardown();
  }
});
