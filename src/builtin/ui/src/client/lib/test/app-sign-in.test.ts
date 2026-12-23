import { assertEquals } from '@std/assert';
import { connectPath, lastUsedText, suggestedName } from '../app-sign-in.ts';

const DAY = 24 * 60 * 60 * 1000;
const now = new Date(2026, 11, 20, 12).getTime();

Deno.test('a phone is called its model where the browser tells it, and what it is where not', async () => {
  const chrome = (model: string) => ({ userAgent: 'Android', userAgentData: { getHighEntropyValues: () => Promise.resolve({ model }) } });
  assertEquals(await suggestedName('android', chrome('Pixel 9')), 'Pixel 9');
  assertEquals(await suggestedName('android', chrome('')), 'Phone');
  assertEquals(await suggestedName('android', { userAgent: 'Android' }), 'Phone');
  assertEquals(await suggestedName('android', { userAgent: 'Android', userAgentData: { getHighEntropyValues: () => Promise.reject(new Error('refused')) } }), 'Phone');
  assertEquals(await suggestedName('ios', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)' }), 'iPhone');
  // Safari on an iPad says it is a Mac's.
  assertEquals(await suggestedName('ios', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' }), 'iPad');
  assertEquals(await suggestedName('other', chrome('Pixel 9')), '');
});

Deno.test('an app password says when it was last used and from where', () => {
  const made = { id: '1', username: 'anna', label: 'Pixel 9', createdAt: new Date(2026, 11, 1, 12).getTime() };
  assertEquals(lastUsedText({ ...made, lastUsedAt: now - 1000, lastFrom: '192.0.2.7' }, now), 'Last used today from 192.0.2.7');
  assertEquals(lastUsedText({ ...made, lastUsedAt: now - 3 * DAY }, now), 'Last used 3 days ago');
  assertEquals(/^Made on .*Dec.*, not used yet$/i.test(lastUsedText(made, now)), true);
});

Deno.test('the page that lets an app in is at its token', () => {
  assertEquals(connectPath('AbC-1_2'), '/connect/AbC-1_2');
});
