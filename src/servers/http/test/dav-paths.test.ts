/** WebDAV's addresses: `/dav/<path>` to the tree and back, and where a MOVE's Destination points. */

import { assertEquals } from '@std/assert';
import { davHref, type DavMount, destination, isDavPath, isFixed, pathUnder, TREE_MOUNT, treePath } from '../dav/paths.ts';

const davPath = (pathname: string) => pathUnder(TREE_MOUNT.prefix, pathname);

Deno.test('/dav and what lies under it are WebDAV; /davx is not', () => {
  assertEquals(isDavPath('/dav'), true);
  assertEquals(isDavPath('/dav/home'), true);
  assertEquals(isDavPath('/davx'), false);
  assertEquals(isDavPath('/file/dav'), false);
});

Deno.test('a WebDAV path names the tree path with each segment decoded', () => {
  assertEquals(davPath('/dav'), '/');
  assertEquals(davPath('/dav/'), '/');
  assertEquals(davPath('/dav//home//anna/'), '/home/anna');
  assertEquals(davPath('/dav/archive/albums/Midsommar%20%232%3F'), '/archive/albums/Midsommar #2?');
  assertEquals(davPath('/dav/home/anna/bl%C3%A5b%C3%A4r%2B100%25.jpg'), '/home/anna/blåbär+100%.jpg');
});

Deno.test('a segment that decodes to a separator, NUL, a dot segment or nothing is refused', () => {
  assertEquals(davPath('/dav/home/anna%2F..%2Fadmin'), undefined);
  assertEquals(davPath('/dav/home/a%00b'), undefined);
  assertEquals(davPath('/dav/home/%2E%2E'), undefined);
  assertEquals(davPath('/dav/home/%E0%A4%A'), undefined);
  assertEquals(davPath('/file/home'), undefined);
});

Deno.test('an href encodes each segment, and a collection ends in a slash', () => {
  assertEquals(davHref(TREE_MOUNT, '/', true), '/dav/');
  assertEquals(davHref(TREE_MOUNT, '/home/anna', true), '/dav/home/anna/');
  assertEquals(davHref(TREE_MOUNT, '/archive/albums/Midsommar #2?/a+b.jpg', false), '/dav/archive/albums/Midsommar%20%232%3F/a%2Bb.jpg');
  for (const path of ['/home/anna/blåbär 100%.jpg', '/a/#?&=+;,']) assertEquals(davPath(davHref(TREE_MOUNT, path, false)), path);
});

Deno.test('a Destination is read against the request, whatever its scheme and host, and must stay in /dav', () => {
  const url = new URL('http://127.0.0.1:8080/dav/home/anna/a.jpg.tacitpart');
  assertEquals(destination(TREE_MOUNT, 'https://ein.wrenfield.example/dav/home/anna/a.jpg', url), { path: '/home/anna/a.jpg' });
  assertEquals(destination(TREE_MOUNT, '/dav/home/anna/b%20c.jpg', url), { path: '/home/anna/b c.jpg' });
  assertEquals(destination(TREE_MOUNT, '/file/home/anna/a.jpg', url), { refused: 502 });
  assertEquals(destination(TREE_MOUNT, 'https://ein.wrenfield.example/dav/../etc/passwd', url), { refused: 502 });
  assertEquals(destination(TREE_MOUNT, '/dav/home/a%2Fb', url), { refused: 400 });
  assertEquals(destination(TREE_MOUNT, null, url), { refused: 400 });
  assertEquals(destination(TREE_MOUNT, '  ', url), { refused: 400 });
});

Deno.test('a mount shows a folder of the tree as its top, and a placed folder in its place there', () => {
  const mount: DavMount = {
    prefix: '/remote.php/dav/files/anna',
    root: '/home/anna',
    placed: [{ name: 'InstantUpload', aliases: ['AutoUpload'], at: '/home/anna/staging/files/pixel' }],
  };
  assertEquals(treePath(mount, '/'), '/home/anna');
  assertEquals(treePath(mount, '/notes/a.txt'), '/home/anna/notes/a.txt');
  assertEquals(treePath(mount, '/InstantUpload'), '/home/anna/staging/files/pixel');
  assertEquals(treePath(mount, '/AutoUpload/Camera/a.jpg'), '/home/anna/staging/files/pixel/Camera/a.jpg');
  assertEquals(treePath(mount, '/notes/InstantUpload'), '/home/anna/notes/InstantUpload');
  assertEquals(['/', '/InstantUpload', '/AutoUpload', '/InstantUpload/Camera', '/notes'].map((path) => isFixed(mount, path)), [true, true, true, false, false]);
  assertEquals(davHref(mount, '/InstantUpload/a b.jpg', false), '/remote.php/dav/files/anna/InstantUpload/a%20b.jpg');
  const url = new URL('http://127.0.0.1:8080/remote.php/dav/files/anna/a.jpg');
  assertEquals(destination(mount, '/remote.php/dav/files/anna/b.jpg', url), { path: '/b.jpg' });
  assertEquals(destination(mount, '/dav/home/anna/b.jpg', url), { refused: 502 });
});
