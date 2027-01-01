import { useCallback, useEffect, useState } from 'react';
import type { AccessInfo, AccessSetResult, ShareLinkCreated } from '@ein/api';
import { countOf } from '../lib/count-of.ts';
import { copyText } from '../lib/clipboard.ts';
import { buildShareCommand, defaultDraft, listedGrants, openingDraft, type ShareDraft, visitorsSee } from '../lib/share.ts';
import { shq } from '../lib/shquote.ts';
import { notify } from '../signals/notify.ts';
import { noteSharingChanged } from '../signals/share.ts';
import { execCommand } from '../signals/shell-client.ts';
import { hiddenShown, shareLinkAddress } from '../signals/user.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

/** What giving a new node its access did. */
export type NewAccessApplied = {
  /** The address of the share link made with it. */
  url?: string;
  /** It is hidden, and this sign-in does not show hidden things: its page would not be found. */
  gone: boolean;
};

/** The access of something that is not made yet, chosen in `NewAccessFields` and given to it once it is there. */
export type NewAccess = {
  /** What there is to choose from; null until read. */
  info: AccessInfo | null;
  loading: boolean;
  error: Error | null;
  /** What it gets when nothing is chosen; null until read. */
  opening: ShareDraft | null;
  /** Whether that is what the folder gives what is made in it, rather than what the reader's new things get. */
  inherits: boolean;
  draft: ShareDraft | null;
  setDraft: (draft: ShareDraft) => void;
  /** The share link to make with it: for how many days it works, null for no end. */
  link: { days: number | null } | null;
  setLink: (link: { days: number | null } | null) => void;
  /** It is other than what it gets by itself. */
  changed: boolean;
  /** Nobody but its owner gets access, by a link neither. */
  ownerOnly: boolean;
  /**
   * Give the node at `path`, once it is made, the access chosen: its link first, then
   * who sees it, which may give it to another owner, so whatever else is set on it is set before.
   * Without `info` it does nothing. What is in it gets the same access.
   */
  apply: (path: string) => Promise<NewAccessApplied>;
  /** `apply` to the node alone and to the nodes at `within`, which are in it: what else is in it keeps the access it has. */
  applyWithin: (path: string, within: readonly string[]) => Promise<NewAccessApplied>;
};

/** How what a form made was set up after it was there (`tellSetUp`). */
export type NewAccessOutcome = Partial<NewAccessApplied> & {
  /** The first thing that could not be set, when one could not. */
  error?: string;
};

/**
 * Tell the reader what they must know of the new thing called `title`: what of it could not be set,
 * that it is hidden, and the link made with it, which a button copies.
 */
export function tellSetUp(title: string, { error, url, gone }: NewAccessOutcome) {
  if (error) notify({ message: `“${title}” is made, but not all of it could be set: ${error}`, color: 'red' });
  if (gone) notify({ message: `“${title}” is hidden: it shows once you show hidden things.` });
  if (!url) return;
  const copy = async () => {
    if (await copyText(url, null)) notify({ message: 'Link copied to clipboard' });
    else notify({ message: 'The browser would not copy the link: it is under Edit, on the Access tab.', color: 'yellow' });
  };
  notify({ message: `The link to “${title}” is made`, color: 'green', action: { label: 'Copy link', onClick: () => void copy() } });
}

type NewAccessOptions = {
  /** Read it; `false` while the form is closed. */
  enabled?: boolean;
  /** It starts with what `folder` gives what is made in it (`--inherit`), as a person or a camera does, rather than with what the reader's new things get. */
  inherits?: boolean;
};

/**
 * The access a new node of `type` made in `folder` is to have, starting from what the reader's new
 * things get, or with `inherits` from what the folder gives (`access-info --new`). Read anew each time
 * `enabled` becomes true.
 */
export function useNewAccess(type: string, folder: string, { enabled = true, inherits = false }: NewAccessOptions = {}): NewAccess {
  const [info, setInfo] = useState<AccessInfo | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [opening, setOpening] = useState<ShareDraft | null>(null);
  const [draft, setDraft] = useState<ShareDraft | null>(null);
  const [link, setLink] = useState<{ days: number | null } | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    setInfo(null);
    setError(null);
    setOpening(null);
    setDraft(null);
    setLink(null);
    execCommand<AccessInfo>(`access-info ${shq(folder)} --new ${shq(type)}${inherits ? ' --inherit' : ''}`)
      .then((read) => {
        if (cancelled) return;
        setInfo(read);
        const start = inherits ? openingDraft(read) : defaultDraft(read);
        setOpening(start);
        setDraft(start);
      })
      .catch((reason) => !cancelled && setError(reason instanceof Error ? reason : new Error(String(reason))));
    return () => {
      cancelled = true;
    };
  }, [type, folder, enabled, inherits]);

  const changed = opening !== null && draft !== null && (link !== null || buildShareCommand(folder, draft) !== buildShareCommand(folder, opening));
  const ownerOnly = draft !== null && link === null && listedGrants(draft).length === 0 && !visitorsSee(draft);

  const give = useCallback(async (path: string, within?: readonly string[]): Promise<NewAccessApplied> => {
    if (!draft) return { gone: false };
    let url: string | undefined;
    let linkError: unknown;
    if (link) {
      try {
        const expiry = link.days === null ? '--never' : `--expires ${Date.now() + link.days * DAY_MS}`;
        const { token } = (await execCommand<ShareLinkCreated>(`share-link create ${shq(path)} ${expiry}`)).link;
        if (token) url = shareLinkAddress(token);
      } catch (reason) {
        // Who sees it is still set; the link is reported after.
        linkError = reason;
      }
    }
    // The node itself last: what is in it may be out of reach once it is hidden or given away.
    const command = within ? buildShareCommand([...within, path], draft, { noRecursive: true }) : buildShareCommand(path, draft);
    const result = await execCommand<AccessSetResult>(command);
    noteSharingChanged(path);
    if (linkError) throw linkError;
    if (result.failed > 0) throw new Error(`the access of ${countOf(result.failed, 'item', 'items')} inside could not be set`);
    return { ...(url ? { url } : {}), gone: draft.hide === true && !hiddenShown.peek() };
  }, [draft, link]);

  const apply = useCallback((path: string) => give(path), [give]);
  const applyWithin = useCallback((path: string, within: readonly string[]) => give(path, within), [give]);

  return { info, loading: enabled && !info && !error, error, opening, inherits, draft, setDraft, link, setLink, changed, ownerOnly, apply, applyWithin };
}
