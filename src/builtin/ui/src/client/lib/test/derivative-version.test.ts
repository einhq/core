/** The `?v=` a rendition's URLs carry: the tab's counter, and a version of the bytes a list gave. */
import { assertEquals } from '@std/assert';
import { bumpDerivativeVersion, bust, srcSetWithVersion, versionedUrl, versionOfItem } from '../derivative-version.ts';

Deno.test('an item with no version and no bump keeps its URL', () => {
  assertEquals(versionOfItem({ path: '/a/plain.jpg' }), 0);
  assertEquals(versionedUrl('/file/a/plain.jpg', { path: '/a/plain.jpg' }), '/file/a/plain.jpg');
  assertEquals(bust('/file/a/plain.jpg', 0), '/file/a/plain.jpg');
});

Deno.test('a version of the bytes goes on the URL, and a bump in this tab after it', () => {
  const item = { path: '/a/b.jpg/regions/face-0/image.avif', version: '0123456789abcdef' };
  assertEquals(versionedUrl('/file/x', item), '/file/x?v=0123456789abcdef');
  bumpDerivativeVersion(item.path);
  assertEquals(versionedUrl('/file/x', item), '/file/x?v=0123456789abcdef.1');
  assertEquals(versionedUrl('/file/x', { path: item.path }), '/file/x?v=1');
});

Deno.test('a srcset carries the version on every candidate', () => {
  assertEquals(srcSetWithVersion('/a 320w, /b?s=1 640w', 'v1'), '/a?v=v1 320w, /b?s=1&v=v1 640w');
});
