/** Which control has focus again after a dialog: the one that opened it, or the owner of the menu it was in. */

import { assertEquals } from '@std/assert';
import { focusToReturnTo } from '../focus-return.ts';

/** As much of an element as the lookup reads: the dropdown it stands in, and the one it controls. */
type Fake = { id: string; inside?: Fake; controls?: string; closest: () => Fake | null; contains: (other: Fake) => boolean };

const element = (id: string, { inside, controls }: { inside?: Fake; controls?: string } = {}): Fake => ({
  id,
  inside,
  controls,
  closest: () => inside ?? null,
  contains: (other) => other.inside?.id === id,
});

function returnsTo(focused: Fake | null, elements: Fake[], body = element('body')) {
  const globals = globalThis as unknown as { document?: unknown; CSS?: unknown };
  const saved = { document: globals.document, CSS: globals.CSS };
  globals.CSS = { escape: (text: string) => text };
  globals.document = {
    activeElement: focused ?? body,
    body,
    querySelector: (selector: string) => elements.find((each) => selector === `[aria-controls="${each.controls}"]`) ?? null,
  };
  try {
    return (focusToReturnTo() as unknown as Fake | null)?.id ?? null;
  } finally {
    Object.assign(globals, saved);
  }
}

Deno.test('focus goes back to the button that opened the dialog, and nowhere when nothing had it', () => {
  assertEquals(returnsTo(element('button'), []), 'button');
  assertEquals(returnsTo(null, []), null);
});

Deno.test("a menu's item gives focus back to the menu's button, through a menu in a menu", () => {
  const menu = element('menu');
  const button = element('button', { controls: 'menu' });
  assertEquals(returnsTo(element('item', { inside: menu }), [button]), 'button');
  const parent = element('parent', { inside: menu, controls: 'submenu' });
  assertEquals(returnsTo(element('item', { inside: element('submenu') }), [button, parent]), 'button');
});

Deno.test('a button in a dialog that no control names keeps focus itself', () => {
  assertEquals(returnsTo(element('button', { inside: element('dialog') }), []), 'button');
});
