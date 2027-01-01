/**
 * share-link — links that open a node, and everything below it, without signing in.
 *
 *   share-link create <path> [--expires <date>|--never] [--as <user>] [--page <route>] [--sockets]
 *                                                         make one; it expires in 30 days unless told
 *   share-link list [<path>]                              a node's links, or every link you made
 *   share-link set <id> --expires <date>|--never          change when one expires
 *   share-link move <id> <path>                           have one open another node instead
 *   share-link remove <id>                                turn one off
 *   share-link open <token> [--session]                   hold the link the token names
 *   share-link reap                                       turn off every link that expired, or whose node was deleted for good
 *
 * A link is a principal of its own: a uid from `LINK_UID_BASE` up, with no account, granted
 * `u:<uid>:r-x` on the node and on everything below it that its creator may change, but for the comments
 * on a node that keeps what is said of it from visitors (`visitorAttrs`), `u:<uid>:--x` on
 * each folder above it it could not pass through otherwise (a group's folder), and a record
 * under `/var/links` saying who it is, what it opens, until when, and how often it was opened.
 * Someone who has not signed in and opens one acts as its uid — with `--session`, their whole
 * session — in place of any link opened before, so they read what this one opens and nothing
 * else; someone signed in stays themselves. Turning one off releases its uid from every node,
 * wherever they went since, and sends whoever acts as it back to the guest.
 *
 * A link made `--as` an account shows things as that account sees them, for a screen that never
 * signs in: whoever opens it reads what the link opens and what the account reads, and like any
 * visitor writes nothing. Only the account itself, or an administrator, makes one, and never as
 * an account a link may not show things as (`displayRefusal`); one that may no longer opens nothing.
 *
 * A link is moved to the node that takes the place of what it opens, a new version of a document:
 * its address, its end and how often it was opened stay, and what it opened is closed to it. Moved to
 * where it is, it passes through the folders its node was put in since.
 *
 * A link opens at the page the node's type or folder has, or at `--page`, a page of the Web UI that
 * shows it (a game's folder, at the game's page); its visitor is held to that page. With `--sockets`
 * its visitors may also connect to the socket nodes under what it opens, as its creator, to take part
 * in something live there, a game's server; nothing else of theirs writes.
 */

import { dirname, join, resolve } from '@std/path';
import { IdLockManager } from '../../../../../lib/async/id-lock-manager.ts';
import { parseArgs } from '../../../../../lib/args/mod.ts';
import { type Access, ADMIN_ACCESS, ADMIN_UID, isAdmin, isVisitor, verifyAccess } from '../../../../../lib/access/mod.ts';
import { accountNamed, displayRefusal } from '../../../../../lib/auth/display-account.ts';
import { readSystemSettings, secondsSetting } from '../../../../../lib/config/mod.ts';
import type { ShareLink, ShareLinkCreated, ShareLinkOpened } from '../../../../../lib/api/access.ts';
import { isToken, newToken, sameToken } from '../../../../../lib/token/mod.ts';
import { NODE_TYPE_SHARE_LINK, type ShareLinkAttrs } from '../../../../../vfs/types/share-link.ts';
import { endLinkSockets } from '../../../../../lib/links/mod.ts';
import { isPathWithin } from '../../../../../vfs/audit.ts';
import type { Command } from '../../../command.ts';
import type { CmdReturn } from '../../../types.ts';
import {
  allLinks,
  DEFAULT_LINK_DAYS,
  describeLink,
  heldLink,
  isExpired,
  LINK_MODE,
  linkAccess,
  linkId,
  linksToDeleted,
  newLinkUid,
  readLink,
  removeLink,
  targetPath,
  titleOf,
  updateHeld,
  userNames,
} from './links.ts';
import { applySubtree, type SubtreeResult } from './walk.ts';
import { LINKS_PATH, USERS_PATH } from '../../../../../lib/paths.ts';

const USAGE =
  'Usage: share-link <create|list|set|move|remove|open|reap> [<path>|<id>|<token>] [--expires <date>|--never] [--as <user>] [--page <route>] [--sockets] [--session]';

/** Whether `page` is a page of the Web UI's own: a path from its root, without `..` or a second `/` to start another host. */
const isPage = (page: string): boolean => /^\/(?!\/)\S*$/.test(page) && page.length <= 512 && !page.split(/[/?#]/).includes('..');

/** Held by a link's id while it is moved, and while `reap` decides on it, so that one given another node is not turned off for the last. */
const moving = new IdLockManager();

const DAY_MS = 24 * 60 * 60 * 1000;

/** What `--expires` or `--never` ask for: epoch ms, null for no expiry, undefined when neither is given. */
const parseExpiry = (flags: { expires?: string; never?: boolean }): number | null | undefined => {
  if (flags.never) return null;
  if (flags.expires === undefined) return undefined;
  const at = /^\d+$/.test(flags.expires) ? Number(flags.expires) : Date.parse(flags.expires);
  if (!Number.isFinite(at)) throw new Error(`--expires takes a date or epoch milliseconds, not '${flags.expires}'`);
  if (at <= Date.now()) throw new Error('--expires has to be in the future');
  return at;
};

/** What a link's entry on a folder above what it opens grants: passing through, not listing. */
const PASS_MODE = 0o1;

/** The folders above `path` that `access`, a link's, cannot pass through, from the root down. */
const closedAbove = async (
  cmd: Command,
  path: string,
  access: Access,
): Promise<{ path: string; props: { acl?: { uid?: number; gid?: number; mode: number }[] } & Parameters<typeof verifyAccess>[1] }[]> => {
  const above: string[] = [];
  for (let at = dirname(path);; at = dirname(at)) {
    above.unshift(at);
    if (at === '/') break;
  }
  const closed = [];
  for (const folder of above) {
    const node = await cmd.sys.vfs.get(ADMIN_ACCESS, folder);
    if (!verifyAccess(access, node.props, 'x')) closed.push({ path: folder, props: node.props });
  }
  return closed;
};

/**
 * Let the link whose principal is `uid` open the node at `path` and everything below it the caller may
 * change, passing through `closed`, the folders above it that are shut to the link.
 */
const letIn = async (cmd: Command, path: string, uid: number, closed: Awaited<ReturnType<typeof closedAbove>>, signal: AbortSignal): Promise<SubtreeResult> => {
  for (const folder of closed) {
    await cmd.sys.vfs.update(cmd.access, folder.path, { props: { acl: [...(folder.props.acl ?? []), { uid, mode: PASS_MODE }] } });
  }
  // Beside whatever each node lists already; a node that has its own access is left out
  // with everything below it, and so are one the caller may not change and the comments on a node
  // that keeps what is said of it from visitors.
  return await applySubtree(cmd.sys.vfs, cmd.access, path, {
    acl: (current) => [...current.filter((entry) => entry.uid !== uid), { uid, mode: LINK_MODE }],
  }, { recursive: true, signal });
};

/** Whether the caller may change the link `link` opens: whoever may change the node, or, once it is gone, whoever made the link. */
const mayManage = async (cmd: Command, link: ShareLinkAttrs): Promise<boolean> => {
  if (isAdmin(cmd.access)) return true;
  const path = await targetPath(cmd, link);
  if (!path) return link.createdBy === cmd.access.uid;
  const node = await cmd.sys.vfs.get(ADMIN_ACCESS, path).catch(() => undefined);
  return node !== undefined && verifyAccess(cmd.access, node.props, 'w');
};

export const shareLink = async (cmd: Command): CmdReturn => {
  const flags = parseArgs(cmd.args, { string: ['expires', 'as', 'page'], boolean: ['never', 'session', 'sockets'] });
  const [sub, arg, to] = flags._;
  const fail = async (message: string): Promise<number> => {
    await cmd.writeError(`share-link: ${message}\n`);
    return 1;
  };

  if (!sub) return await fail(USAGE);

  try {
    if (sub === 'create') {
      if (!arg) return await fail('create needs the path of the node to open');
      const path = resolve(cmd.cwd, arg);
      const node = await cmd.sys.vfs.get(cmd.access, path);
      if (!verifyAccess(cmd.access, node.props, 'w')) return await fail(`${path}: only someone who may change it can share it by link`);

      const account = flags.as === undefined ? undefined : await accountNamed(cmd.sys.vfs, flags.as);
      if (flags.as !== undefined) {
        if (!account) return await fail(`--as ${flags.as}: no such account`);
        if (account.node.attrs.uid !== cmd.access.uid && !isAdmin(cmd.access)) {
          return await fail(`--as ${flags.as}: only an administrator makes a link that shows things as another account`);
        }
        const refusal = await displayRefusal(cmd.sys.vfs, account);
        if (refusal) return await fail(`--as ${flags.as}: ${refusal}`);
      }

      if (flags.page !== undefined && !isPage(flags.page)) return await fail(`--page ${flags.page}: a page of the Web UI, from its root, such as /games/<module>/<game>`);

      const expiry = parseExpiry(flags);
      const now = Date.now();
      const expiresAt = expiry === undefined ? now + DEFAULT_LINK_DAYS * DAY_MS : expiry ?? undefined;
      const token = newToken();
      const id = await linkId(token);
      const uid = await newLinkUid(cmd);

      // Whoever opens it passes through the folders above what it opens, which a group's keep shut to
      // anyone outside it: the link is given passing through each, by someone who may change it.
      const closed = await closedAbove(cmd, path, { uid, gid: uid, gids: [], link: { id, uid } });
      const shut = closed.find((folder) => !verifyAccess(cmd.access, folder.props, 'w'));
      if (shut) return await fail(`${path}: whoever opens the link could not pass through ${shut.path}, and only someone who may change it can let them`);

      const attrs: ShareLinkAttrs = {
        token,
        uid,
        target: node.id,
        ...(account ? { as: account.node.attrs.uid } : {}),
        ...(flags.page !== undefined ? { page: flags.page } : {}),
        ...(flags.sockets ? { sockets: true as const } : {}),
        createdBy: cmd.access.uid,
        createdAt: now,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        opened: 0,
      };
      await cmd.sys.vfs.create<ShareLinkAttrs>(ADMIN_ACCESS, NODE_TYPE_SHARE_LINK, LINKS_PATH, id, { props: { mode: 0o600 }, attrs });

      const interrupt = new AbortController();
      cmd.onInterrupt(() => interrupt.abort());

      let result;
      try {
        result = await letIn(cmd, path, uid, closed, interrupt.signal);
      } catch (error) {
        await removeLink(cmd, id, uid);
        throw error;
      }

      const created: ShareLinkCreated = {
        link: await describeLink(cmd.sys.vfs, id, attrs, path, true, await userNames(cmd.sys.vfs, USERS_PATH)),
        updated: result.updated,
        pinned: result.pinned,
        failed: result.failed,
      };
      if (cmd.json) await cmd.writeJSON(created satisfies ShareLinkCreated);
      else {
        const shows = `${account ? ` as ${account.username}` : ''}${flags.page !== undefined ? ` at ${flags.page}` : ''}${flags.sockets ? ', its sockets to connect to' : ''}`;
        await cmd.writeLn(`/s/${token}  opens ${path}${shows}${expiresAt ? ` until ${new Date(expiresAt).toISOString()}` : ''}`);
      }
      return 0;
    }

    if (sub === 'list') {
      const names = await userNames(cmd.sys.vfs, USERS_PATH);
      const node = arg ? await cmd.sys.vfs.get(cmd.access, resolve(cmd.cwd, arg)) : undefined;
      const links: ShareLink[] = [];

      for (const entry of await allLinks(cmd)) {
        const link = entry.node.attrs;
        if (node ? link.target !== node.id : link.createdBy !== cmd.access.uid && !isAdmin(cmd.access)) continue;
        const path = await targetPath(cmd, link);
        if (!path) continue;
        links.push(await describeLink(cmd.sys.vfs, entry.name, link, path, await mayManage(cmd, link), names));
      }
      links.sort((a, b) => b.createdAt - a.createdAt);

      if (cmd.json) await cmd.writeJSON(links satisfies ShareLink[]);
      else {
        for (const link of links) {
          const until = link.expiresAt ? new Date(link.expiresAt).toISOString() : 'never';
          const shows = (link.as ? `  as ${link.as.name ?? link.as.uid}${link.as.refusal ? ` (opens nothing: ${link.as.refusal})` : ''}` : '') +
            (link.page ? `  at ${link.page}` : '') + (link.sockets ? '  sockets' : '');
          await cmd.writeLn(`${link.id}  ${link.path}${shows}  expires ${until}  opened ${link.opened}${link.token ? `  /s/${link.token}` : ''}`);
        }
      }
      return 0;
    }

    if (sub === 'set' || sub === 'remove') {
      if (!arg) return await fail(`${sub} needs a link's id`);
      const record = await readLink(cmd, arg);
      if (!record) return await fail(`${arg}: no such link`);
      if (!(await mayManage(cmd, record.attrs))) return await fail(`${arg}: only someone who may change what it opens can change the link`);

      if (sub === 'remove') {
        const cleared = await removeLink(cmd, arg, record.attrs.uid);
        if (cmd.json) await cmd.writeJSON({ ok: true, id: arg, cleared });
        else await cmd.writeLn(`Turned off ${arg}; ${cleared} node(s) no longer open to it`);
        return 0;
      }

      const expiry = parseExpiry(flags);
      if (expiry === undefined) return await fail('set needs --expires <date> or --never');
      const updated = await cmd.sys.vfs.update<ShareLinkAttrs>(ADMIN_ACCESS, join(LINKS_PATH, arg), {
        attrs: { expiresAt: expiry },
      });
      await updateHeld(cmd, arg, heldLink(arg, updated.attrs));

      const link = await describeLink(cmd.sys.vfs, arg, updated.attrs, await targetPath(cmd, updated.attrs) ?? '', true, await userNames(cmd.sys.vfs, USERS_PATH));
      if (cmd.json) await cmd.writeJSON(link satisfies ShareLink);
      else await cmd.writeLn(`${arg} expires ${link.expiresAt ? new Date(link.expiresAt).toISOString() : 'never'}`);
      return 0;
    }

    if (sub === 'move') {
      if (!arg || !to) return await fail("move needs a link's id and the path of the node it is to open");
      return await moving.withLocks([arg], async () => {
        const record = await readLink(cmd, arg);
        if (!record) return await fail(`${arg}: no such link`);
        if (!(await mayManage(cmd, record.attrs))) return await fail(`${arg}: only someone who may change what it opens can change the link`);
        // Such a link opens a page of its own, or gives more than its node: whoever made it says where.
        const { as, page, sockets, createdBy } = record.attrs;
        if ((as !== undefined || page !== undefined || sockets) && createdBy !== cmd.access.uid && !isAdmin(cmd.access)) {
          return await fail(`${arg}: only who made it can move a link made with --as, --page or --sockets`);
        }
        const path = resolve(cmd.cwd, to);
        const node = await cmd.sys.vfs.get(cmd.access, path);
        if (!verifyAccess(cmd.access, node.props, 'w')) return await fail(`${path}: only someone who may change it can share it by link`);

        const { uid } = record.attrs;
        let closed = await closedAbove(cmd, path, { uid, gid: uid, gids: [], link: { id: arg, uid } });
        const shut = closed.find((folder) => !verifyAccess(cmd.access, folder.props, 'w'));
        if (shut) return await fail(`${path}: whoever opens the link could not pass through ${shut.path}, and only someone who may change it can let them`);

        const interrupt = new AbortController();
        cmd.onInterrupt(() => interrupt.abort());

        const left = node.id === record.attrs.target ? undefined : await targetPath(cmd, record.attrs);
        if (left && (isPathWithin(path, left) || isPathWithin(left, path))) return await fail(`${path}: one of it and ${left} is inside the other; make a new link`);

        if (!left && node.id !== record.attrs.target) {
          // What it opened is in a trash or gone: closed to it by its uid, so that it stays so when put back.
          await cmd.sys.vfs.releaseOwner(ADMIN_ACCESS, { kind: 'uid', id: uid, to: ADMIN_UID });
          closed = await closedAbove(cmd, path, { uid, gid: uid, gids: [], link: { id: arg, uid } });
        }

        const close = (at: string) => applySubtree(cmd.sys.vfs, ADMIN_ACCESS, at, { acl: (current) => current.filter((entry) => entry.uid !== uid) }, { recursive: true });
        const opened = await letIn(cmd, path, uid, closed, interrupt.signal);
        if (opened.failed > 0) await cmd.writeError(`share-link: ${opened.failed} node(s) under ${path} could not be opened to it\n`);
        if (node.id !== record.attrs.target) {
          if (interrupt.signal.aborted) {
            await close(path);
            return await fail(`${arg}: interrupted; it opens what it did`);
          }
          await cmd.sys.vfs.update<ShareLinkAttrs>(ADMIN_ACCESS, join(LINKS_PATH, arg), { attrs: { target: node.id } });
          // As the administrator: what the link opened is closed to it whoever owns it now.
          if (left) await close(left);
          endLinkSockets(arg, 'the link was moved');
        }

        const link = await describeLink(cmd.sys.vfs, arg, { ...record.attrs, target: node.id }, path, true, await userNames(cmd.sys.vfs, USERS_PATH));
        if (cmd.json) await cmd.writeJSON(link satisfies ShareLink);
        else await cmd.writeLn(`${arg} opens ${path}`);
        return 0;
      });
    }

    if (sub === 'open') {
      // One answer for a token that names nothing and one that names an expired link would tell a
      // guesser which tokens once existed; they get the same.
      const dead = 'this link does not open anything any more';
      if (!arg || !isToken(arg)) return await fail(dead);
      const id = await linkId(arg);
      const record = await readLink(cmd, id);
      if (!record || !sameToken(record.attrs.token, arg) || isExpired(record.attrs)) return await fail(dead);

      const path = await targetPath(cmd, record.attrs);
      if (!path) return await fail(dead);
      const node = await cmd.sys.vfs.get(ADMIN_ACCESS, path);

      // A link that shows things as an account no longer may once the account is gone, disabled,
      // or in a group whose members no link shows things as.
      const access = await linkAccess(cmd.sys.vfs, id, record.attrs);
      if (!access) return await fail(dead);

      // Someone signed in stays themselves: what they may see is their own account's to say.
      if (isVisitor(cmd.access)) {
        await cmd.actAsLink(access, flags.session, secondsSetting(await readSystemSettings(cmd.sys.vfs), 'CFG_LINK_SESSION_EXPIRES_SEC'));
      }
      await cmd.sys.vfs.update<ShareLinkAttrs>(ADMIN_ACCESS, join(LINKS_PATH, id), {
        attrs: { opened: record.attrs.opened + 1, lastOpenedAt: Date.now() },
      });
      await cmd.recordAccess({ event: 'link-open', linkId: id, path });

      const opened: ShareLinkOpened = {
        id,
        path,
        type: node.type,
        title: titleOf(node, path),
        ...(record.attrs.expiresAt !== undefined ? { expiresAt: record.attrs.expiresAt } : {}),
        ...(record.attrs.page ? { route: record.attrs.page } : {}),
      };
      if (cmd.json) await cmd.writeJSON(opened satisfies ShareLinkOpened);
      else await cmd.writeLn(`Opened ${path}`);
      return 0;
    }

    if (sub === 'reap') {
      if (!isAdmin(cmd.access)) return await fail('reap turns off every link that opens nothing any more, which only an administrator may');
      const now = Date.now();
      let expired = 0;
      let orphaned = 0;
      const live = [];
      for (const entry of await allLinks(cmd)) {
        if (!isExpired(entry.node.attrs, now)) {
          live.push(entry);
          continue;
        }
        await removeLink(cmd, entry.name, entry.node.attrs.uid);
        expired++;
      }
      for (const { name, node } of await linksToDeleted(cmd, live)) {
        await moving.withLocks([name], async () => {
          // One moved to another node since it was listed opens that.
          if ((await readLink(cmd, name))?.attrs.target !== node.attrs.target) return;
          await removeLink(cmd, name, node.attrs.uid);
          orphaned++;
        });
      }
      if (cmd.json) await cmd.writeJSON({ ok: true, removed: expired + orphaned });
      else {
        if (expired > 0) await cmd.writeLn(`Turned off ${expired} expired link(s)`);
        if (orphaned > 0) await cmd.writeLn(`Turned off ${orphaned} link(s) to what was deleted`);
      }
      return 0;
    }

    return await fail(`unknown subcommand '${sub}'\n${USAGE}`);
  } catch (error) {
    return await fail(error instanceof Error ? error.message : String(error));
  }
};

shareLink.spec = {
  name: 'share-link',
  guest: true,
  effect: 'read' as const,
  description: 'Make, list, change and turn off links that open a node without signing in',
  args: [
    {
      name: 'subcommand',
      type: 'string' as const,
      writes: ['create', 'set', 'move', 'remove', 'open', 'reap'],
      description: 'create | list | set | move | remove | open | reap',
    },
    { name: 'target', type: 'path' as const, description: 'create and list: the node; set, move and remove: the link id; open: the token' },
    { name: 'to', type: 'path' as const, optional: true, description: 'move: the node the link is to open instead' },
  ],
  flags: [
    { name: 'expires', type: 'string' as const, description: 'create and set: when the link stops working, a date or epoch ms (default: 30 days)' },
    { name: 'never', type: 'bool' as const, description: 'create and set: the link does not expire' },
    {
      name: 'as',
      type: 'user' as const,
      description:
        "create: the link shows things as this account sees them, read-only, for a screen that never signs in (yours, or for an administrator one that is not an administrator's)",
    },
    {
      name: 'page',
      type: 'string' as const,
      description: "create: the page of the Web UI the link opens, in place of the one the node's type or folder has (/games/<module>/<game>)",
    },
    {
      name: 'sockets',
      type: 'bool' as const,
      description: "create: whoever holds the link may also connect to the socket nodes under what it opens, as you, to take part in something live there (a game's servers)",
    },
    { name: 'session', type: 'bool' as const, description: 'open: act as the link in the whole session, not just this shell' },
  ],
  examples: [
    'share-link create /archive/albums/Exempelalbum',
    'share-link create /archive/dashboards/Kitchen.yaml --as display --never',
    'share-link create /groups/family/game --page /games --sockets',
    'share-link list /archive/albums/Exempelalbum',
    "share-link move 0123456789abcdef '/archive/documents/2025/Kestrel Mutual/policy.pdf'",
    'share-link remove 0123456789abcdef',
  ],
  returns: 'create: the link and how many nodes it reached (ShareLinkCreated); list: ShareLink[]; set and move: ShareLink; open: what it opens (ShareLinkOpened).',
};
