import { assertEquals } from '@std/assert';
import { timeLocale } from '../../signals/config.ts';
import { formatRange, formatWhen } from '../format.ts';

/** `Intl` has thin and narrow spaces in a range, and around its dash one or none, by its version: what matters here is the words. */
const when = (...args: Parameters<typeof formatWhen>): string => formatWhen(...args).replace(/\s+/g, ' ').replace(/ ?– ?/g, '–');

Deno.test('formatRange keeps the precision a date was recorded with, in Swedish by default', () => {
  assertEquals(formatRange('1966'), '1966');
  assertEquals(formatRange('1966-04'), 'apr. 1966');
  assertEquals(formatRange('1966-04-03'), '3 apr. 1966');
  assertEquals(formatRange('1966', '1968'), '1966 – 1968');
  assertEquals(formatRange('1998-06-12T14:03:00', '1998-06-14T21:00:00'), '12 juni 1998 – 14 juni 1998');
  // One day, however many times of it.
  assertEquals(formatRange('1998-06-12T09:00:00', '1998-06-12T21:00:00'), '12 juni 1998');
  assertEquals(formatRange(undefined), '');
});

Deno.test('formatWhen says a span once: the days of one month, the months of one year, or the years', () => {
  assertEquals(when('1998-06-12T14:03:00', '1998-06-14T21:00:00'), '12–14 juni 1998');
  assertEquals(when('1998-06-12T09:00:00', '1998-06-12T21:00:00'), '12 juni 1998');
  assertEquals(when('1998-06-12'), '12 juni 1998');
  assertEquals(when('1998-06-28', '1998-08-02'), 'juni–aug. 1998');
  assertEquals(when('1998-06-28', '2001-01-02'), '1998–2001');
  assertEquals(when(undefined), '');
});

Deno.test('formatWhen is no closer than a date was recorded', () => {
  assertEquals(when('1966'), '1966');
  assertEquals(when('1966', '1968'), '1966–1968');
  assertEquals(when('1966-04'), 'apr. 1966');
  assertEquals(when('1966-04', '1966-06-03'), 'apr.–juni 1966');
  assertEquals(when('sometime'), 'sometime');
});

Deno.test('formatWhen without the year, for a list grouped by it', () => {
  assertEquals(when('1998-06-12', '1998-06-14', { year: false }), '12–14 juni');
  assertEquals(when('1998-06-28', '1998-08-02', { year: false }), 'juni–aug.');
  // Across a New Year the group's year does not say which.
  assertEquals(when('1998-12-28', '1999-01-03', { year: false }), 'dec. 1998–jan. 1999');
  assertEquals(when('1966', undefined, { year: false }), '');
  assertEquals(when('1966', '1968', { year: false }), '1966–1968');
});

Deno.test("formatWhen follows the reader's time locale", () => {
  timeLocale.value = 'en-GB';
  try {
    assertEquals(when('1998-06-12', '1998-06-14'), '12–14 Jun 1998');
    assertEquals(when('1998-06-28', '1998-08-02'), 'Jun–Aug 1998');
  } finally {
    timeLocale.value = 'sv-SE';
  }
});
