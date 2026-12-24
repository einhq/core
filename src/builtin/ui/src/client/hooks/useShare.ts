import { useCallback, useEffect, useState } from 'react';
import type { ShareDraft, ShareSaveOptions } from '../lib/share.ts';
import { buildFollowAllCommand, buildReferenceCommand, buildShareCommand } from '../lib/share.ts';
import { shq } from '../lib/shquote.ts';
import { execCommand } from '../signals/shell-client.ts';
import { findShareHolder } from '../signals/private-media.ts';
import type { AccessInfo, AccessSetResult, ShareLinkCreated } from '@ein/api';
export type { AccessInfo, AccessSetResult, EffectiveEntry } from '@ein/api';

/** When a link stops working: epoch ms, or null for never. */
export type LinkExpiry = number | null;

/** The flag for an expiry; none for a new link left to the server's default. */
const expiryFlag = (expiry: LinkExpiry | undefined): string => (expiry === undefined ? '' : expiry === null ? ' --never' : ` --expires ${expiry}`);

type UseShareResult = {
  info: AccessInfo | null;
  /**
   * Bumped when `info` is read afresh as a whole — on opening and after a save — and not when only
   * its links or exceptions are: a draft resets on the first and survives the second.
   */
  revision: number;
  loading: boolean;
  error: Error | null;
  /** Send a draft; resolves with the counts so the caller can report them. `at` is where the node is by now, when it was moved. */
  save: (draft: ShareDraft, opts?: ShareSaveOptions, at?: string) => Promise<AccessSetResult>;
  /** Make a link; without an expiry it works for the server's default time. */
  /** `as`: the account a display link shows the node as (`share-link create --as`). */
  /** `opens`: the page the link opens and whether its sockets are joined (`--page`, `--sockets`). */
  createLink: (expiry?: LinkExpiry, as?: string, opens?: { page: string; sockets?: boolean }) => Promise<ShareLinkCreated>;
  setLinkExpiry: (id: string, expiry: LinkExpiry) => Promise<void>;
  removeLink: (id: string) => Promise<void>;
  /** Share nodes below this one as this one is, and let its changes reach them again. */
  shareLikeThis: (paths: string[]) => Promise<AccessSetResult>;
  /** Share every node below this one that has its own access as this one is, those not listed too. */
  shareAllLikeThis: () => Promise<AccessSetResult>;
  /** Share this node as `reference` is, and let changes from above reach it again. */
  shareLike: (reference: string, at?: string) => Promise<AccessSetResult>;
};

/**
 * Who has access to a node, read and written.
 *
 * `enabled` exists because the dialog is closed most of the time: mounting an
 * Access button on every album card should not cost a directory listing each.
 */
export function useShare(path: string | undefined, enabled = true): UseShareResult {
  const [info, setInfo] = useState<AccessInfo | null>(null);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const fetchInfo = useCallback(async () => {
    if (!path || !enabled) return;

    try {
      setLoading(true);
      setError(null);
      setInfo(await execCommand<AccessInfo>(`access-info ${shq(path)}`));
      setRevision((current) => current + 1);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
      setInfo(null);
    } finally {
      setLoading(false);
    }
  }, [path, enabled]);

  useEffect(() => {
    fetchInfo();
  }, [fetchInfo]);

  /** Read the links and the exceptions again, and nothing a draft is made from. */
  const refreshParts = useCallback(async () => {
    if (!path) return;
    const fresh = await execCommand<AccessInfo>(`access-info ${shq(path)}`);
    setInfo((current) => current && { ...current, links: fresh.links, exceptions: fresh.exceptions, exceptionCount: fresh.exceptionCount });
  }, [path]);

  const save = useCallback(async (draft: ShareDraft, opts?: ShareSaveOptions, at = path) => {
    if (!at) throw new Error('no node to share');
    const result = await execCommand<AccessSetResult>(buildShareCommand(at, draft, opts));
    await fetchInfo();
    return result;
  }, [path, fetchInfo]);

  const createLink = useCallback(async (expiry?: LinkExpiry, as?: string, opens?: { page: string; sockets?: boolean }) => {
    if (!path) throw new Error('no node to share');
    const opening = opens ? ` --page ${shq(opens.page)}${opens.sockets ? ' --sockets' : ''}` : '';
    const created = await execCommand<ShareLinkCreated>(`share-link create ${shq(path)}${expiryFlag(expiry)}${as ? ` --as ${shq(as)}` : ''}${opening}`);
    await refreshParts();
    return created;
  }, [path, refreshParts]);

  const setLinkExpiry = useCallback(async (id: string, expiry: LinkExpiry) => {
    await execCommand(`share-link set ${shq(id)}${expiryFlag(expiry)}`);
    await refreshParts();
  }, [refreshParts]);

  const removeLink = useCallback(async (id: string) => {
    await execCommand(`share-link remove ${shq(id)}`);
    await refreshParts();
  }, [refreshParts]);

  const shareLikeThis = useCallback(async (paths: string[]) => {
    if (!path) throw new Error('no node to share');
    const result = await execCommand<AccessSetResult>(buildReferenceCommand(paths, path));
    await refreshParts();
    return result;
  }, [path, refreshParts]);

  const shareAllLikeThis = useCallback(async () => {
    if (!path) throw new Error('no node to share');
    const result = await execCommand<AccessSetResult>(buildFollowAllCommand(path));
    await refreshParts();
    return result;
  }, [path, refreshParts]);

  const shareLike = useCallback(async (reference: string, at = path) => {
    if (!at) throw new Error('no node to share');
    const result = await execCommand<AccessSetResult>(buildReferenceCommand([at], reference));
    await fetchInfo();
    return result;
  }, [path, fetchInfo]);

  return { info, revision, loading, error, save, createLink, setLinkExpiry, removeLink, shareLikeThis, shareAllLikeThis, shareLike };
}

/**
 * What a node that has its own access keeps it apart from (`findShareHolder`). Null while
 * `enabled` is false or the read has not answered.
 */
export function useShareHolder(path: string, enabled: boolean): AccessInfo | null {
  const [holder, setHolder] = useState<AccessInfo | null>(null);

  useEffect(() => {
    setHolder(null);
    if (!enabled) return;
    let cancelled = false;
    findShareHolder(path)
      .then((found) => !cancelled && setHolder(found ?? null))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [path, enabled]);

  return holder;
}
