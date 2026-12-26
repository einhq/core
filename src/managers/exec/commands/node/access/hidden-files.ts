import type { Access } from '../../../../../lib/access/mod.ts';
import type { NodeId, NodePath, NodeQueryCursor, NodeQueryEntry, NodeVFS } from '../../../../../vfs/mod.ts';
import { NODE_TYPE_FILE } from '../../../../../vfs/types/file.ts';

/** Hidden files read per query page. */
const HIDDEN_PAGE = 1000;

/** The hidden files in the folder or album at `path` that `access` can read, each once; what a file itself holds is not among them. */
export async function* hiddenFilesIn(vfs: NodeVFS, access: Access, path: NodePath): AsyncGenerator<NodeQueryEntry> {
  const seen = new Set<NodeId>();
  let after: NodeQueryCursor | undefined;
  for (;;) {
    const page = await vfs.query(access, { types: [NODE_TYPE_FILE], hidden: true, within: path, ...(after ? { after } : {}), limit: HIDDEN_PAGE });
    for (const hit of page) {
      if (hit.node.props.softlink || seen.has(hit.id)) continue;
      seen.add(hit.id);
      yield hit;
    }
    if (page.length < HIDDEN_PAGE) return;
    const last = page[page.length - 1];
    after = { value: last.sortValue, id: last.id };
  }
}
