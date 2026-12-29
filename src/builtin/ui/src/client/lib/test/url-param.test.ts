import { assertEquals } from '@std/assert';
import { withParam } from '../url-param.ts';

Deno.test('parameters changed together are all changed, and a later change starts from the URL', async () => {
  const url = () => new URLSearchParams('genre=Drama&q=pier');
  withParam(url(), 'genre', '');
  assertEquals(withParam(url(), 'tab', 'films').toString(), 'q=pier&tab=films');
  await Promise.resolve();
  assertEquals(withParam(url(), 'tab', 'series').toString(), 'genre=Drama&q=pier&tab=series');
});
