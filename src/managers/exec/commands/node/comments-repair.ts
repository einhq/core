import { basename, dirname } from '@std/path';
import { ADMIN_ACCESS, isPinned } from '../../../../lib/access/mod.ts';
import type { CommentsRepair } from '../../../../lib/api/mod.ts';
import { parseArgs } from '../../../../lib/args/mod.ts';
import { isKeptComment, keepsWords, withoutLinks } from '../../../../lib/comments/kept.ts';
import { COMMENT_MIMETYPE, commentAccess, COMMENTS_DIR, isComment } from '../../../../lib/comments/mod.ts';
import { mergeAcl } from '../../../../lib/mode/mod.ts';
import { type Node, type NodeId, NodeNotFoundError, type NodePath, type NodePropsUpdate } from '../../../../vfs/mod.ts';
import { NODE_TYPE_FILE } from '../../../../vfs/types/file.ts';
import type { Command } from '../../command.ts';
import type { CmdReturn } from '../../types.ts';

/** Markdown files one query page returns. */
const PAGE = 500;

/** The mode core up to 0.3.17 and importer up to 0.17.1 made every comment with. */
const OPEN_MODE = 0o664;

/**
 * What closes `comment` to whoever does not read `folder`, the one it is in, the comments folder of
 * `on`; undefined when nothing has to. The comment is also given the access a new one gets there: whoever
 * changed the access of `on` may not have been allowed to change someone else's comment, and those let in
 * then read it as everyone else. A pinned one is only closed.
 */
const closing = (comment: Node, on: Node, folder: Node): NodePropsUpdate | undefined => {
  if ((comment.props.mode & 0o777) !== OPEN_MODE) return undefined;
  const made = commentAccess(comment.props.uid, on.props, folder.props);
  if (made.mode === OPEN_MODE) return undefined;
  const mode = (comment.props.mode & ~0o777) | made.mode;
  if (isPinned(comment)) return { mode };

  const acl = [...comment.props.acl ?? [], ...made.acl ?? []];
  if (folder.props.gid !== comment.props.gid && folder.props.mode & 0o040) acl.push({ gid: folder.props.gid, mode: 0o6 });
  return { mode, ...(acl.length > 0 ? { acl: mergeAcl(acl) } : {}) };
};

/** `node` without its share links' entries; undefined when it has none. */
const unlinked = ({ props: { acl } }: Node): NodePropsUpdate | undefined => {
  const kept = withoutLinks(acl ?? []);
  return kept.length < (acl?.length ?? 0) ? { acl: kept } : undefined;
};

/**
 * What the comment `comment` in `folder`, the comments folder of `on`, is given: closed to everyone else
 * (`closing`), and to the share links that open `on` when that keeps what is said of it from visitors.
 */
const mended = (comment: Node, on: Node, folder: Node): NodePropsUpdate | undefined => {
  const props = closing(comment, on, folder);
  if (!keepsWords(on)) return props;
  const unlinks = unlinked({ ...comment, props: { ...comment.props, ...(props?.acl ? { acl: props.acl } : {}) } });
  return props || unlinks ? { ...props, ...unlinks } : undefined;
};

/**
 * Closes the comments an earlier release left readable by everyone else, whoever has opened any share
 * link among them, where the folder they are in is not, and those on a node that keeps what is said of
 * it from visitors, a document, to whoever has its link, with the folder they are in. A comment is told by where it lies, its type
 * and tier, and the mode it was made with: one given another access since keeps it. One in a trash has
 * no path and is not looked at until it is put back.
 */
export const commentsRepair = async (cmd: Command): CmdReturn => {
  const flags = parseArgs(cmd.args, { boolean: ['apply', 'verbose'], alias: { v: 'verbose' } });
  const apply = Boolean(flags.apply);
  const verbose = Boolean(flags.verbose) && !cmd.json;
  const vfs = cmd.sys.vfs;
  const interrupt = new AbortController();
  cmd.onInterrupt(() => interrupt.abort());

  const answer: CommentsRepair = { checked: 0, closed: 0, failed: 0, complete: true };
  const fail = async (path: NodePath, error: unknown) => {
    // One removed meanwhile is open to nobody.
    if (error instanceof NodeNotFoundError) return;
    answer.failed++;
    await cmd.writeError(`comments-repair: ${path}: ${error instanceof Error ? error.message : String(error)}\n`);
  };

  const seen = new Set<NodeId>();
  const seenFolders = new Set<NodePath>();
  let after: { value: string | null; id: NodeId } | undefined;
  for (let ended = false; !ended && !interrupt.signal.aborted;) {
    const page = await vfs.query(ADMIN_ACCESS, {
      types: [NODE_TYPE_FILE],
      where: [{ ref: 'mimetype', op: 'eq', value: COMMENT_MIMETYPE }],
      after,
      limit: PAGE,
    });
    const comments = page.filter(({ absPath, node }) => {
      if (basename(dirname(absPath)) !== COMMENTS_DIR || !isComment(node) || seen.has(node.id)) return false;
      seen.add(node.id);
      return true;
    });
    answer.checked += comments.length;

    const dirs = [...new Set(comments.map(({ absPath }) => dirname(absPath)))];
    const read = await Promise.allSettled(dirs.map((dir) => Promise.all([vfs.get(ADMIN_ACCESS, dirname(dir)), vfs.get(ADMIN_ACCESS, dir)])));
    const folders = new Map(dirs.map((dir, i) => [dir, read[i]]));

    const changes: { ref: NodePath; props: NodePropsUpdate }[] = [];
    for (const [dir, folder] of folders) {
      if (folder.status === 'rejected' || seenFolders.has(dir)) continue;
      seenFolders.add(dir);
      const [on, node] = folder.value;
      const props = isKeptComment({ ...on, name: basename(dirname(dir)) }, { ...node, name: COMMENTS_DIR }) ? unlinked(node) : undefined;
      if (props) changes.push({ ref: dir, props });
    }
    for (const { absPath, node } of comments) {
      const folder = folders.get(dirname(absPath))!;
      if (folder.status === 'rejected') {
        await fail(absPath, folder.reason);
        continue;
      }
      const props = mended(node, ...folder.value);
      if (props) changes.push({ ref: absPath, props });
    }
    const settled = apply ? await vfs.updateEach(ADMIN_ACCESS, changes, { signal: interrupt.signal }) : undefined;
    for (const [i, { ref }] of changes.entries()) {
      const outcome = settled?.[i];
      if (outcome?.status === 'rejected') {
        if (!interrupt.signal.aborted) await fail(ref, outcome.reason);
        continue;
      }
      answer.closed++;
      if (verbose) await cmd.writeLn(`${apply ? 'closed' : 'to be closed'}: ${ref}`);
    }

    ended = page.length < PAGE;
    after = page.length > 0 ? { value: null, id: page[page.length - 1].id } : undefined;
  }
  answer.complete = !interrupt.signal.aborted;

  if (cmd.json) {
    await cmd.writeJSON(answer satisfies CommentsRepair);
  } else {
    await cmd.writeLn(
      `${answer.checked} comment(s) checked${answer.complete ? '' : ', not all: run it again'}: ` +
        `${answer.closed} ${apply ? 'closed' : 'to be closed'}, folders of comments among them` +
        `${answer.failed > 0 ? `, ${answer.failed} failed` : ''}${apply ? '' : ' (dry run; --apply does it)'}`,
    );
  }
  if (interrupt.signal.aborted) return 130;
  return answer.failed > 0 ? 1 : 0;
};

commentsRepair.spec = {
  name: 'comments-repair',
  admin: true,
  effect: 'read' as const,
  description:
    'Close the comments an earlier release left readable, by their path, by someone who is not signed in, by way of any share link, and those on a document to whoever has its link; whoever else reads what a comment is on, by the link of an album or a photo too, reads it as before',
  args: [],
  flags: [
    { name: 'apply', writes: true, type: 'bool' as const, description: 'Close them (default is a dry run)' },
    { name: 'v', type: 'bool' as const, description: 'Name each comment' },
  ],
  examples: ['comments-repair -v', 'comments-repair --apply'],
  returns: 'how many comments it looked at, how many it closed, the folders of comments on documents counted with them, and how many failed. One in a trash is not looked at.',
};
