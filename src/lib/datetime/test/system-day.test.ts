import { assertEquals } from '@std/assert';
import { atClock, testInZone } from '../../../testing/mod.ts';
import { systemDay } from '../mod.ts';

testInZone(import.meta.url, 'Europe/Stockholm', 'systemDay east of UTC is the new day from midnight there', async () => {
  // Two hours ahead in summer, one in winter.
  assertEquals(systemDay(Date.parse('2026-07-14T21:59:59Z')), '2026-07-14');
  assertEquals(systemDay(Date.parse('2026-07-14T22:00:00Z')), '2026-07-15');
  assertEquals(systemDay(Date.parse('2026-12-31T22:59:59Z')), '2026-12-31');
  assertEquals(systemDay(Date.parse('2026-12-31T23:00:00Z')), '2027-01-01');
  assertEquals(await atClock('2026-07-14T22:30:00Z', () => Promise.resolve(systemDay())), '2026-07-15');
});

testInZone(import.meta.url, 'America/Los_Angeles', 'systemDay west of UTC is still the day before after midnight in UTC', () => {
  assertEquals(systemDay(Date.parse('2026-07-15T06:59:59Z')), '2026-07-14');
  assertEquals(systemDay(Date.parse('2026-07-15T07:00:00Z')), '2026-07-15');
  return Promise.resolve();
});
