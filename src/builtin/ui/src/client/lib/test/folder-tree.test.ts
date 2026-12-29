/** The folder dialog's rows: the way down to what is chosen, and what is left out. */
import { assertEquals } from '@std/assert';
import type { TreeNodeData } from '@mantine/core';
import { type Folder, folderRows, foldersAbove } from '../folder-tree.ts';

const outline = (rows: TreeNodeData[]): unknown[] => rows.map(({ label, children }) => children ? [label, outline(children)] : label);

Deno.test('the folders above a path start at the root', () => {
  assertEquals(foldersAbove('/srv/media/films'), ['/', '/srv', '/srv/media']);
  assertEquals(foldersAbove('/'), []);
});

Deno.test('rows are sorted, and hidden folders are left out but on the way to the one shown', () => {
  const listings = new Map<string, Folder[]>([
    ['/', [{ name: 'srv' }, { name: '.cache' }, { name: 'home' }]],
    ['/srv', [{ name: 'disk 10' }, { name: 'disk 2' }, { name: '.films' }, { name: '.trash' }]],
  ]);
  assertEquals(outline(folderRows(listings, '/srv/.films')), [['/', ['home', ['srv', ['.films', 'disk 2', 'disk 10']]]]]);
});

Deno.test('the way down is there where a folder on it cannot be listed', () => {
  const listings = new Map<string, Folder[] | null>([['/', null], ['/home', null], ['/home/anna', [{ name: 'films' }]]]);
  assertEquals(outline(folderRows(listings, '/home/anna')), [['/', [['home', [['anna', ['films']]]]]]]);
});

Deno.test('the way down is there where a folder on it is not made yet', () => {
  const listings = new Map<string, Folder[] | null>([['/', [{ name: 'home' }]], ['/mnt', []]]);
  assertEquals(outline(folderRows(listings, '/mnt')), [['/', ['home', ['mnt', []]]]]);
});

Deno.test('a folder can be opened until it is known to hold none', () => {
  const [root] = folderRows(new Map<string, Folder[]>([['/', [{ name: 'a' }, { name: 'b' }, { name: 'c', opens: false }]], ['/b', []]]), '/');
  assertEquals(root.children?.map(({ hasChildren }) => hasChildren), [true, false, false]);
});
