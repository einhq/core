/** `events` and `onthisday` with no day named ask their providers for the day it is in EiN's time zone. */
import { assertEquals } from '@std/assert';
import type { EventEntry, OnThisDayEntry } from '../../../../lib/api/feeds.ts';
import { atClock, createTestContext, testInZone } from '../../../../testing/mod.ts';

const testCtx = createTestContext({ boot: true });

testInZone(import.meta.url, 'Europe/Stockholm', 'events and onthisday just past midnight take the new day', async () => {
  await testCtx.setup();
  const setup = await testCtx.server.createShellClient();
  try {
    await setup.execString('mkdir -p /opt/feeds');
    const provide = (name: string, entry: string) => setup.execString(`printf '%s\\n' 'echo "[${entry}]"' > /opt/feeds/${name} && chmod 755 /opt/feeds/${name}`);
    await provide('events-alpha', '{\\"date\\":\\"2026-07-15\\",\\"title\\":\\"asked $*\\",\\"route\\":\\"/a\\"}');
    await provide('onthisday-alpha', '{\\"year\\":2019,\\"title\\":\\"asked $*\\",\\"route\\":\\"/a\\"}');
    await setup.execString(`echo 'export PATH="$PATH:/opt/feeds"' >> /etc/bashrc`);
    const shell = await testCtx.server.createShellClient();
    try {
      await atClock('2026-07-14T22:30:00Z', async () => {
        const events = await shell.execJson<EventEntry[]>('events --days-ahead 0 --days-past 0');
        assertEquals(events.map((entry) => entry.title), ['asked --today 2026-07-15 --days-ahead 0 --days-past 0 --limit 16']);
        const onthisday = await shell.execJson<OnThisDayEntry[]>('onthisday');
        assertEquals(onthisday.map((entry) => entry.title), ['asked 07-15 --limit 8']);
      });
    } finally {
      shell.close();
    }
  } finally {
    setup.close();
    await testCtx.teardown();
  }
});
