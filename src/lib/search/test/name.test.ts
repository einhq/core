/**
 * `nameOf`: the name a search hit is shown and name-sorted under.
 */

import { assertEquals } from '@std/assert';
import type { Node } from '../../../vfs/mod.ts';
import { nameOf } from '../sources.ts';

const node = (attrs: Record<string, unknown>) => ({ attrs }) as unknown as Node;

Deno.test('a hit is named by its name, else its title, else its path', () => {
  assertEquals(nameOf(node({ name: 'Anna Andersson', title: 'Other' }), '/archive/people/anna'), 'Anna Andersson');
  assertEquals(nameOf(node({ title: 'Äppelkaka med kanel' }), '/archive/recipes/appelkaka-med-kanel'), 'Äppelkaka med kanel');
  assertEquals(nameOf(node({ name: ' ', title: 'Äppelkaka' }), '/archive/recipes/appelkaka'), 'Äppelkaka');
  assertEquals(nameOf(node({}), '/library/2010/harbour.jpg'), 'harbour.jpg');
  assertEquals(nameOf(undefined, '/library/2010/harbour.jpg'), 'harbour.jpg');
});
