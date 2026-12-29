/** The tree of a folder dialog, built from the listings it has. */

import type { TreeNodeData } from '@mantine/core';
import { baseName, joinPath, parentPath } from './node-path.ts';

export type Folder = {
  name: string;
  /** False when it is known to hold nothing. */
  opens?: boolean;
};

/** The folders in a folder, and its path as whoever listed it says it: absolute, whatever was asked for. */
export type FolderListing = { path: string; folders: Folder[] };

/** The folders above `path`, `/` first. */
export function foldersAbove(path: string): string[] {
  const above: string[] = [];
  for (let at = path; at !== '/';) {
    at = parentPath(at);
    above.unshift(at);
  }
  return above;
}

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/**
 * The rows, from `/` down. A folder that is not in `listings` has no children yet. Names starting
 * with a dot are left out, but for those on the way to `shown`; that way is there whatever the
 * listings say, also where a folder on it cannot be listed (`null`) or is not made yet.
 */
export function folderRows(listings: ReadonlyMap<string, Folder[] | null>, shown: string): TreeNodeData[] {
  const way = new Set([...foldersAbove(shown), shown]);
  const childrenOf = (path: string): TreeNodeData[] | undefined => {
    const listed = listings.get(path);
    if (listed === undefined) return undefined;
    const next = [...way].find((each) => each !== '/' && parentPath(each) === path);
    const folders = listed ?? [];
    const missing = next && !folders.some(({ name }) => name === baseName(next)) ? [{ name: baseName(next) }] : [];
    return [...folders, ...missing]
      .filter(({ name }) => !name.startsWith('.') || way.has(joinPath(path, name)))
      .sort((a, b) => byName.compare(a.name, b.name))
      .map((folder) => row(joinPath(path, folder.name), folder));
  };
  const row = (path: string, { name, opens }: Folder): TreeNodeData => {
    const children = childrenOf(path);
    return { value: path, label: name, hasChildren: children ? children.length > 0 : opens !== false, ...(children ? { children } : {}) };
  };
  return [row('/', { name: '/' })];
}
