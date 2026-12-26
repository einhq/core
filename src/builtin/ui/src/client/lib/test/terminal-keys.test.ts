import { assertEquals } from '@std/assert';
import { altKeyOf } from '../../components/Terminal/shortcuts.ts';

Deno.test('altKeyOf: the letter typed, or the one of its place when Alt types another character', () => {
  assertEquals(altKeyOf({ key: 't', code: 'KeyT' }), 't');
  assertEquals(altKeyOf({ key: 'T', code: 'KeyT' }), 't');
  assertEquals(altKeyOf({ key: '†', code: 'KeyT' }), 't');
  assertEquals(altKeyOf({ key: 'Dead', code: 'KeyN' }), 'n');
  assertEquals(altKeyOf({ key: 'w', code: 'KeyZ' }), 'w');
  assertEquals(altKeyOf({ key: 'ArrowLeft', code: 'ArrowLeft' }), 'ArrowLeft');
});
