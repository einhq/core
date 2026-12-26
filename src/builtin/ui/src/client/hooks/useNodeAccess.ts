import { useEffect, useState } from 'react';
import type { AccessInfo, AccessSetResult } from '@ein/api';
import { countOf } from '../lib/count-of.ts';
import { buildShareCommand, isPrivateMedia, openingDraft, type ShareDraft } from '../lib/share.ts';
import { closeLightboxWithoutReturn, currentMediaItem } from '../signals/album.ts';
import { notify } from '../signals/notify.ts';
import { noteSharingChanged, type ShareLinkOptions } from '../signals/share.ts';
import { hiddenShown } from '../signals/user.ts';
import { useAccessIds } from './useAccessIds.ts';
import { type LinkExpiry, useShare, useShareHolder } from './useShare.ts';

/** All there is to say of a save that reached everything. */
const SAVED = 'Saved.';

/** What a write did, in a sentence or two; failures make it a warning. */
type AccessReport = { text: string; warn: boolean };

const saveReport = (result: AccessSetResult): AccessReport => {
  const parts = [SAVED];
  if (result.unhidden) parts.push(`${countOf(result.unhidden, 'file shows', 'files show')} again.`);
  if (result.stillHidden) parts.push(`${countOf(result.stillHidden, 'file stays', 'files stay')} hidden.`);
  if (result.pinned > 0) {
    parts.push(result.pinned === 1 ? '1 item inside has its own access.' : `${countOf(result.pinned, 'item', 'items')} inside have their own access.`);
  }
  if (result.failed > 0) parts.push(`${countOf(result.failed, 'item', 'items')} inside were left as they were: you cannot change them.`);
  return { text: parts.join(' '), warn: result.failed > 0 };
};

type NodeAccessOptions = {
  /** Fetch and show; `false` while its dialog is closed. */
  enabled?: boolean;
  /** How a link made here opens the node, in place of what its module says of its type or folder. */
  link?: ShareLinkOptions;
};

/** Who may see and change a node, being edited (`useNodeAccess`). */
export type NodeAccess = {
  path: string;
  info: AccessInfo | null;
  loading: boolean;
  error: Error | null;
  link?: ShareLinkOptions;
  /** Whether the reader may change it. */
  editable: boolean;
  draft: ShareDraft | null;
  setDraft: (draft: ShareDraft) => void;
  /** Hide it or show it again, leaving the rest as it is. */
  setHide: (draft: ShareDraft) => void;
  /** What a node that has its own access is kept apart from. */
  holder: AccessInfo | null;
  /** Whether a save gives the node back to `holder`'s access. */
  follow: boolean;
  followHolder: () => void;
  /** Whether a save would change anything. */
  changed: boolean;
  /** Any write, which holds the controls still; `saving` is `save`'s own. */
  busy: boolean;
  saving: boolean;
  report: AccessReport | null;
  /**
   * Write the draft, if it changed: `gone` when the node is hidden from this sign-in by it, which it
   * has then said, and which closes a viewer on it. Throws when it cannot, once `report` says why.
   */
  save: () => Promise<{ gone: boolean }>;
  /**
   * `save` for a dialog that closes on it, as the last thing it saves, since the node may get
   * another owner: what there is to know is then said in a toast. `at` is where the node is when
   * what was saved before it moved it.
   */
  saveAndClose: (at?: string) => Promise<{ gone: boolean }>;
  /** These are written at once: a link copied before a save would open nothing. */
  createLink: (expiry?: LinkExpiry, as?: string) => Promise<void>;
  setLinkExpiry: (id: string, expiry: LinkExpiry) => Promise<void>;
  removeLink: (id: string) => Promise<void>;
  /** Give nodes inside it, or all that have their own, this one's access again. */
  shareLikeThis: (paths: string[]) => Promise<void>;
  shareAllLikeThis: () => Promise<void>;
};

/**
 * Who has access to the node at `path`, read each time `enabled` becomes true and edited as a draft:
 * people are changed in it and saved together, in one walk over everything below the node, while a
 * link is made, changed and deleted at once.
 */
export function useNodeAccess(path: string, { enabled = true, link }: NodeAccessOptions = {}): NodeAccess {
  const share = useShare(path, enabled);
  const { info, revision, loading, error } = share;
  const access = useAccessIds();

  const [draft, setDraft] = useState<ShareDraft | null>(null);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [report, setReport] = useState<AccessReport | null>(null);
  // A node that has its own access can be given back to what holds it: then the draft shows the
  // holder's access, and a save takes it from there and lets the holder's changes reach it again.
  const holder = useShareHolder(path, enabled && info?.pinned === true);
  const [follow, setFollow] = useState(false);

  // A fresh read replaces the draft: the dialog opens on what is actually stored, and a save
  // re-reads so the rows show what the server settled on. Reading only the links again does not.
  useEffect(() => {
    if (info) setDraft(openingDraft(info));
    setFollow(false);
  }, [revision]);

  useEffect(() => {
    if (!enabled) setReport(null);
  }, [enabled]);

  const editable = info?.canEdit === true;
  const changed = info !== null && draft !== null && (follow || buildShareCommand(path, draft) !== buildShareCommand(path, openingDraft(info)));

  /** Run a write and report what it did or why it failed, which it then throws. */
  const write = async <T extends AccessReport | null>(action: () => Promise<T>): Promise<T> => {
    setBusy(true);
    setReport(null);
    try {
      const done = await action();
      setReport(done);
      return done;
    } catch (err) {
      setReport({ text: err instanceof Error ? err.message : String(err), warn: true });
      throw err;
    } finally {
      setBusy(false);
      // Even a failed write may have changed part of it.
      noteSharingChanged(path);
    }
  };
  /** `write` for a control of its own, whose failure the report is all there is to say of. */
  const run = async (action: () => Promise<AccessReport | null>): Promise<void> => {
    await write(action).catch(() => {});
  };

  const saveDraft = async (at = path): Promise<{ gone: boolean; report: AccessReport | null }> => {
    if (!info || !draft || !changed) return { gone: false, report: null };
    const own = isPrivateMedia({ mode: info.mode, uid: info.owner.uid, acl: [] }, access?.uid) &&
      info.grants.every((grant) => grant.source === 'primary' || grant.level === 'none');
    // A folder or album made private keeps its owner alone out front, and what it holds its own access: a save changes it alone.
    const noRecursive = own && info.pinned && info.type !== 'file';
    // Hidden while this sign-in does not show hidden things, it is gone from here once saved: the
    // dialog, and a viewer on it, close rather than read it again.
    const gone = draft.hide === true && !hiddenShown.peek();
    setSaving(true);
    try {
      const done = await write(async () => saveReport(follow && holder ? await share.shareLike(holder.path, at) : await share.save(draft, { noRecursive }, at)));
      return { gone, report: done };
    } finally {
      setSaving(false);
      if (gone) {
        const viewed = currentMediaItem.peek()?.path;
        if (viewed && (viewed === path || viewed.startsWith(`${path}/`))) closeLightboxWithoutReturn();
        notify({ message: 'Hidden: it shows again once you show hidden things.' });
      }
    }
  };

  return {
    path,
    info,
    loading,
    error,
    ...(link ? { link } : {}),
    editable,
    draft,
    setDraft: (next) => {
      setDraft(next);
      setFollow(false);
    },
    setHide: setDraft,
    holder,
    follow,
    followHolder: () => {
      if (!holder) return;
      setDraft(openingDraft(holder));
      setFollow(true);
    },
    changed,
    busy,
    saving,
    report,
    save: async () => ({ gone: (await saveDraft()).gone }),
    saveAndClose: async (at) => {
      const { gone, report } = await saveDraft(at);
      if (report && report.text !== SAVED) notify({ message: report.text, ...(report.warn ? { color: 'yellow' } : {}) });
      return { gone };
    },
    createLink: (expiry, as) =>
      run(async () => {
        const created = await share.createLink(expiry, as, link);
        return created.failed > 0 ? { text: `The link does not open ${countOf(created.failed, 'item', 'items')} inside that you may not change.`, warn: true } : null;
      }),
    setLinkExpiry: (id, expiry) => run(async () => (await share.setLinkExpiry(id, expiry), null)),
    removeLink: (id) => run(async () => (await share.removeLink(id), null)),
    shareLikeThis: (paths) => run(async () => (await share.shareLikeThis(paths), null)),
    shareAllLikeThis: () => run(async () => (await share.shareAllLikeThis(), null)),
  };
}
