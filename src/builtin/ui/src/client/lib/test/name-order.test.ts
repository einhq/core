import { assertEquals } from '@std/assert';
import { nameLanguage } from '../../signals/config.ts';
import { compareNames, initialOf } from '../name-order.ts';

const inLanguage = (language: string, run: () => void) => {
  const before = nameLanguage.value;
  nameLanguage.value = language;
  try {
    run();
  } finally {
    nameLanguage.value = before;
  }
};

/** What `names` are cut into when they stand in order, as a list of names cuts them. */
const cut = (names: string[]): string[] => {
  const initials = names.toSorted(compareNames).map(initialOf);
  return initials.filter((initial, at) => initial !== initials[at - 1]);
};

const NAMES = [
  'Åsa',
  'anna',
  'Albin',
  'Ängla',
  'Örjan',
  'Olof',
  'Élise',
  'Erik',
  'Ýrsa',
  'Zack',
  'Æra',
  'Ümit',
  'Yngve',
  '3 Exempelgatan',
  '12 Exempelgatan',
  '"Bo" Exempel',
  '(Cecilia)',
  'Øyvind',
  'Đuro',
  'David',
  'ßen',
  'Жанна',
];

Deno.test("names: each letter comes once in a list in the archive's language", () => {
  inLanguage('en', () => assertEquals(cut(NAMES), ['#', '0–9', 'A', 'D', 'E', 'O', 'S', 'U', 'Y', 'Z', 'Ж']));
  inLanguage('sv', () => assertEquals(cut(NAMES), ['#', '0–9', 'A', 'D', 'E', 'O', 'S', 'Y', 'Z', 'Å', 'Ä', 'Ö', 'Ж']));
});

Deno.test('names: Å, Ä and Ö follow Z in Swedish and stand among A and O in English', () => {
  inLanguage('sv', () => {
    assertEquals(['Östen', 'Åsa', 'Zack', 'Ängla', 'Anna'].toSorted(compareNames), ['Anna', 'Zack', 'Åsa', 'Ängla', 'Östen']);
    assertEquals(['åsa', 'Ängla', 'Österexempel', 'Élise'].map(initialOf), ['Å', 'Ä', 'Ö', 'E']);
    // Written as a letter and a mark after it, as a file system may.
    assertEquals(initialOf('A\u030asa'), 'Å');
  });
  inLanguage('en', () => {
    assertEquals(['Östen', 'Åsa', 'Zack', 'Ängla', 'Anna'].toSorted(compareNames), ['Ängla', 'Anna', 'Åsa', 'Östen', 'Zack']);
    assertEquals(['åsa', 'Ängla', 'Österexempel', 'Élise', 'A\u030asa'].map(initialOf), ['A', 'A', 'O', 'E', 'A']);
  });
});

Deno.test('names: what begins with no letter is under # or 0–9', () => {
  assertEquals(['  "Bo" Exempel', '? Exempel', '—', '', '3 Exempelgatan'].map(initialOf), ['#', '#', '#', '#', '0–9']);
});
