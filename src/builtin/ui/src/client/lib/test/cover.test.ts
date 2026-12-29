import { assertEquals } from '@std/assert';
import { NO_RENDITIONS } from '@ein/api';
import { coverAt } from '../cover.ts';
import { renditionTable } from '../../signals/renditions.ts';
import { TEST_RENDITIONS } from './rendition-table.ts';

Deno.test("coverAt: a picture's grid rendition, and the picture itself behind it", () => {
  renditionTable.value = TEST_RENDITIONS;
  assertEquals(coverAt('/archive/albums/a/files/p.jpg'), {
    url: '/file/archive/albums/a/files/p.jpg/thumbnails/512x512.avif',
    fallbackUrl: '/file/archive/albums/a/files/p.jpg',
  });
  assertEquals(coverAt(undefined), undefined);
  assertEquals(coverAt(''), undefined);
});

Deno.test('coverAt: a face crop has no renditions, and is shown as it is', () => {
  renditionTable.value = TEST_RENDITIONS;
  assertEquals(coverAt('/archive/albums/a/files/p.jpg/regions/r1/image.avif'), { url: '/file/archive/albums/a/files/p.jpg/regions/r1/image.avif' });
});

Deno.test('coverAt: without a rendition table the picture itself', () => {
  renditionTable.value = NO_RENDITIONS;
  assertEquals(coverAt('/archive/albums/a/files/p.jpg'), { url: '/file/archive/albums/a/files/p.jpg' });
});
