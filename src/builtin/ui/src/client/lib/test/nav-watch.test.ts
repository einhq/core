import { assertEquals } from '@std/assert';
import { changesNav, navFolders } from '../../signals/nav-watch.ts';

const files = ['/etc/ui/nav.json', '/groups/sailors/.ui/nav.json', '/home/anna/.ui/nav.json'];

Deno.test("navFolders: each file's folder, once", () => {
  assertEquals(navFolders([...files, '/etc/ui/other.json']), ['/etc/ui', '/groups/sailors/.ui', '/home/anna/.ui']);
  assertEquals(navFolders([]), []);
});

Deno.test('changesNav: a write, a new file or a removal of one of them, any move, and what happens to its folder', () => {
  for (const type of ['created', 'updated', 'deleted']) {
    assertEquals(changesNav({ type, path: '/home/anna/.ui/nav.json' }, files), true, type);
    assertEquals(changesNav({ type, path: '/home/anna/.ui/draft.json' }, files), false, type);
  }
  assertEquals(changesNav({ type: 'moved', path: '/home/anna/.ui/nav.json.off' }, files), true);
  assertEquals(changesNav({ type: 'child-detached', path: '/home/anna/.ui' }, files), true);
  assertEquals(changesNav({ type: 'deleted', path: '/home/anna/.ui' }, files), true);
});
