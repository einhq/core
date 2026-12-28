/** Which route opens a node: core's for a device, a module's for a folder it is under or for its type. */

import { assertEquals } from '@std/assert';
import { nodeRoutes, openRoute, shareLinkKinds, shareLinkOf, shareLinkOfNew } from '../../signals/module-ui.ts';

Deno.test('open route: a folder key wins over the type, the longest folder over a shorter, and {rest} is the path below it', () => {
  nodeRoutes.value = {
    person: '/people/{name}',
    file: '/files/{path}',
    '/etc/things/': '/things/{rest}',
    '/etc/things/deep/': '/deep/{rest}?in={parent}',
  };
  assertEquals(openRoute('file', '/etc/things/hall-light.yaml'), '/things/hall-light');
  assertEquals(openRoute('file', '/etc/things/deep/a.b.yaml'), '/deep/a.b?in=deep');
  assertEquals(openRoute('file', '/etc/things/mod/x.yaml'), '/things/mod%2Fx');
  assertEquals(openRoute('directory', '/etc/things'), null);
  assertEquals(openRoute('person', '/archive/people/Anna Andersson'), '/people/Anna%20Andersson');
  assertEquals(openRoute('file', '/home/anna/notes.md'), '/files/%2Fhome%2Fanna%2Fnotes.md');
  assertEquals(openRoute('device', '/dev/hall-plug'), '/devices/hall-plug');
  nodeRoutes.value = {};
});

Deno.test("open route: what is under a folder left out has none, not a shorter folder's nor its type's", () => {
  nodeRoutes.value = { file: '/files/{path}', '/archive/papers/': '/papers?paper={path}', '/archive/papers/kinds/': false };
  assertEquals(openRoute('file', '/archive/papers/kinds/letter.yaml'), null);
  assertEquals(openRoute('file', '/archive/papers/kinds/deep/letter.yaml'), null);
  assertEquals(openRoute('file', '/archive/papers/2025/bill.pdf'), '/papers?paper=%2Farchive%2Fpapers%2F2025%2Fbill.pdf');
  assertEquals(openRoute('file', '/archive/papers/2025/kinds/bill.pdf'), '/papers?paper=%2Farchive%2Fpapers%2F2025%2Fkinds%2Fbill.pdf');
  nodeRoutes.value = {};
});

Deno.test("open route: a folder's route is for the types it names, and not for what a file keeps in its own folders", () => {
  nodeRoutes.value = { directory: '/folders/{path}', '/archive/papers/': { route: '/papers?paper={path}', types: ['file'] }, '/etc/things/': '/things/{rest}' };
  assertEquals(openRoute('file', '/archive/papers/2025/bill.pdf'), '/papers?paper=%2Farchive%2Fpapers%2F2025%2Fbill.pdf');
  assertEquals(openRoute('directory', '/archive/papers/2025'), null);
  assertEquals(openRoute('file', '/archive/papers/2025/bill.pdf/metadata/text'), null);
  assertEquals(openRoute('file', '/archive/papers/2025/bill.pdf/thumbnails/preview.webp'), null);
  assertEquals(openRoute('file', '/etc/things/hall-light.yaml/metadata/text'), null);
  assertEquals(openRoute('directory', '/etc/things/mod'), '/things/mod');
  nodeRoutes.value = {};
});

Deno.test("open route: a folder's route with a depth is for what is that many levels below it", () => {
  nodeRoutes.value = {
    '/etc/things/': { route: '/things/{rest}', types: ['file'], depth: 1 },
    '/etc/things.d/': { route: '/things/{rest}', types: ['file'], depth: 2 },
  };
  assertEquals(openRoute('file', '/etc/things/hall-light.yaml'), '/things/hall-light');
  assertEquals(openRoute('file', '/etc/things/hall-light.yaml/scripts/check.sh'), null);
  assertEquals(openRoute('file', '/etc/things.d/mod/x.yaml'), '/things/mod%2Fx');
  assertEquals(openRoute('file', '/etc/things.d/x.yaml'), null);
  assertEquals(openRoute('file', '/etc/things.d/mod/x.yaml/scripts/check.sh'), null);
  nodeRoutes.value = {};
});

Deno.test("open route and share link: a folder's extension is for the names that end with it", () => {
  nodeRoutes.value = { '/etc/things/': { route: '/things/{rest}', extension: '.yaml' } };
  shareLinkKinds.value = { '/etc/things/': { shows: 'account', extension: '.yaml' } };
  assertEquals(openRoute('file', '/etc/things/hall-light.yaml'), '/things/hall-light');
  assertEquals(shareLinkOf('file', '/etc/things/hall-light.yaml')?.shows, 'account');
  assertEquals(shareLinkOfNew('file', '/etc/things')?.shows, 'account');
  for (const path of ['/etc/things/README.md', '/etc/things/README', '/etc/things/hall-light.yaml.bak', '/etc/things/notyaml']) {
    assertEquals(openRoute('file', path), null);
    assertEquals(shareLinkOf('file', path), undefined);
  }
  nodeRoutes.value = {};
  shareLinkKinds.value = {};
});

Deno.test("share links: a folder's key is for what is under it, of the types it names when it names any", () => {
  shareLinkKinds.value = { album: { shows: 'node' }, '/archive/papers/': { shows: 'node', noun: 'paper', types: ['file'] } };
  assertEquals(shareLinkOf('album', '/archive/albums/Sailing')?.shows, 'node');
  assertEquals(shareLinkOf('file', '/archive/papers/2025/bill.pdf')?.noun, 'paper');
  assertEquals(shareLinkOf('directory', '/archive/papers/2025'), undefined);
  assertEquals(shareLinkOf('file', '/archive/albums/Sailing/a.jpg'), undefined);
  shareLinkKinds.value = {};
});

Deno.test('share links: a folder left out gets none, nor does what a file keeps in its own folders', () => {
  shareLinkKinds.value = { '/archive/papers/': { shows: 'node', types: ['file'] }, '/archive/papers/kinds/': false };
  assertEquals(shareLinkOf('file', '/archive/papers/kinds/letter.yaml'), undefined);
  assertEquals(shareLinkOf('file', '/archive/papers/kinds/deep/letter.yaml'), undefined);
  assertEquals(shareLinkOf('file', '/archive/papers/kinds.pdf')?.shows, 'node');
  assertEquals(shareLinkOf('file', '/archive/papers/2025/kinds/bill.pdf')?.shows, 'node');
  assertEquals(shareLinkOf('file', '/archive/papers/bill.pdf/metadata/text'), undefined);
  assertEquals(shareLinkOf('file', '/archive/papers/bill.pdf/thumbnails/preview.webp'), undefined);
  shareLinkKinds.value = {};
});
