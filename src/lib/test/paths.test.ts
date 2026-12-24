/** The path segment a name gives. */

import { assertEquals } from '@std/assert';
import { asciiLetters, slugifyName } from '../paths.ts';

Deno.test('asciiLetters writes each letter as its counterpart, capitals as capitals', () => {
  assertEquals(asciiLetters('Åsa Öberg, Ærø'), 'Asa Oberg, Aero');
  assertEquals(asciiLetters('Weiß & Łódź'), 'Weiss & Lodz');
});

Deno.test('slugifyName writes a name as Capital_Underscore, and a slug gives itself', () => {
  for (const name of ['Åsa Öberg-Lind', 'ÅSA ÖBERG-LIND', '  åsa / öberg-lind!', 'Asa_Oberg-Lind']) assertEquals(slugifyName(name), 'Asa_Oberg-Lind');
  assertEquals(slugifyName("Anna's garden, we’ll see"), 'Annas_Garden_Well_See');
  assertEquals(slugifyName('5 dl - crème\n fraîche'), '5_Dl_Creme_Fraiche');
  assertEquals(slugifyName('Asa_Oberg-2'), 'Asa_Oberg-2');
  assertEquals(slugifyName('???'), '');
});

Deno.test('slugifyName keeps the letters of a word with a capital where they matter', () => {
  assertEquals(slugifyName('Canon EOS 5D mark II', { keepCapitals: true }), 'Canon_EOS_5D_Mark_II');
  assertEquals(slugifyName('iPhone 4S', { keepCapitals: true }), 'iPhone_4S');
});
