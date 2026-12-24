import { assertEquals } from '@std/assert';
import type { DomainEvent } from '../../../lib/events/mod.ts';
import { eventAt } from '../subject.ts';

const event = (subject: string, data?: DomainEvent['data']): DomainEvent => ({ id: '1', type: 'test.fact', subject, time: 0, data });

Deno.test('an event follows its subject, with the paths in its data that moved along', () => {
  const face = event('/archive/albums/Old/a.jpg/metadata/faces/0', {
    filePath: '/archive/albums/Old/a.jpg',
    beside: '/archive/albums/Older/b.jpg',
    mimetype: 'image/jpeg',
    count: 2,
  });

  const moved = eventAt(face, '/archive/albums/New/a.jpg/metadata/faces/0');
  assertEquals(moved.subject, '/archive/albums/New/a.jpg/metadata/faces/0');
  assertEquals(moved.data, {
    filePath: '/archive/albums/New/a.jpg',
    beside: '/archive/albums/Older/b.jpg',
    mimetype: 'image/jpeg',
    count: 2,
  });
});

Deno.test('an event whose subject itself was renamed keeps the paths beside it', () => {
  const upload = event('/work/a.jpg.part', { filePath: '/work/a.jpg.part', beside: '/work/b.jpg' });
  assertEquals(eventAt(upload, '/work/a.jpg').data, { filePath: '/work/a.jpg', beside: '/work/b.jpg' });
});

Deno.test('an event is left as it is where its subject has not moved', () => {
  const still = event('/work/a.jpg');
  assertEquals(eventAt(still, '/work/a.jpg'), still);
  assertEquals('data' in eventAt({ id: '1', type: 'test.fact', subject: '/work/a.jpg', time: 0 }, '/work/b.jpg'), false);
});
