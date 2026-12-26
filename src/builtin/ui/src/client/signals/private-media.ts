/**
 * Private media: a node its owner alone may read. Making something private asks first
 * (`MakePrivateHost`); making it not private gives it the sharing it would have had.
 *
 * Hidden media (`HIDDEN_BIT`, EIN-2119), apart from it: shown only while the sign-in shows hidden
 * things, to whoever else may read it too. `setHidden` hides it or shows it again.
 */

import { signal } from '@preact/signals-react';
import type { AccessInfo, AccessSetResult, NodeOwnership } from '@ein/api';
import { countOf } from '../lib/count-of.ts';
import { focusToReturnTo } from '../lib/focus-return.ts';
import { buildDefaultSharingCommand, buildHideCommand, buildReferenceCommand, isHiddenNode, isPrivateMedia } from '../lib/share.ts';
import { shq } from '../lib/shquote.ts';
import { notify } from './notify.ts';
import { noteSharingChanged } from './share.ts';
import { execCommand } from './shell-client.ts';
import { closeLightboxWithoutReturn, currentMediaItem } from './album.ts';
import { currentUser, hiddenShown, mayWrite } from './user.ts';

/** What is to be made private, and what to do once it is. */
export type MakePrivateRequest = {
  paths: string[];
  /** A folder or an album: it alone is made its owner's, and nobody else gets through it to what it holds. */
  container?: boolean;
  /** What it is called in the dialog's title: `this photo`, `3 photos`, `this album`. */
  noun: string;
  /** Called once it is private, with whether it still shows here: it does, as its owner's. */
  onDone?: (shown: boolean) => void;
  /** The list that asked updates what it shows itself (`noteSharingChanged`). */
  inPlace?: boolean;
};

/** The request the make-private dialog is open for, or null. */
export const makePrivateRequest = signal<MakePrivateRequest | null>(null);

/** What had focus when the dialog was asked for. */
let opener: HTMLElement | null = null;

/** Ask to make `paths` private: the dialog says what follows. */
export function openMakePrivate(request: MakePrivateRequest): void {
  openMakePrivateFrom(focusToReturnTo(), request);
}

/**
 * `openMakePrivate` for one that asks only after waiting for something: `returnTo`, taken
 * (`focusToReturnTo`) before the wait, is what the closed dialog focuses.
 */
export function openMakePrivateFrom(returnTo: HTMLElement | null, request: MakePrivateRequest): void {
  opener = returnTo;
  makePrivateRequest.value = request;
}

/**
 * Close the dialog and give focus back to what opened it. Mantine's own focus return does not after
 * the first opening of a page load, which mounts the dialog already open, nor to a menu's item.
 */
export function closeMakePrivate(): void {
  makePrivateRequest.value = null;
  opener?.focus({ preventScroll: true });
  opener = null;
}

/** Whether the reader may make anything private: signed in, and not showing things as a group. */
export const mayMakePrivate = (): boolean => mayWrite.value;

/** Whether a node is private media of the signed-in account's, as its ownership says. */
export const isOwnPrivateMedia = (ownership: Pick<NodeOwnership, 'mode' | 'uid' | 'acl'> | undefined): boolean =>
  ownership !== undefined && isPrivateMedia(ownership, currentUser.value?.uid);

/** Whether a node is hidden, as its ownership says. */
export const isHiddenMedia = (ownership: Pick<NodeOwnership, 'mode'> | undefined): boolean => ownership !== undefined && isHiddenNode(ownership);

/** Whether the signed-in account may hide `ownership`'s node or show it again: its owner, or an administrator. */
export const mayHide = (ownership: Pick<NodeOwnership, 'uid'> | undefined): boolean =>
  ownership !== undefined && mayWrite.value && (ownership.uid === currentUser.value?.uid || currentUser.value?.admin === true);

/**
 * Hide `paths`, each with what it holds, or with `hide` false show them again, their sharing as it
 * is. Hidden while this sign-in does not show hidden things, what the viewer shows of them closes.
 * Says what it did, or why not, and answers whether any of them changed. With `inPlace` the list
 * that asked updates what it shows itself (`noteSharingChanged`).
 */
export async function setHidden(paths: string[], hide: boolean, { inPlace = false }: { inPlace?: boolean } = {}): Promise<boolean> {
  if (paths.length === 0) return false;
  try {
    const { failed } = await execCommand<AccessSetResult>(buildHideCommand(paths, hide));
    const viewed = currentMediaItem.peek()?.path;
    if (hide && !hiddenShown.peek() && viewed && paths.some((path) => viewed === path || viewed.startsWith(`${path}/`))) closeLightboxWithoutReturn();
    const what = paths.length === 1 ? (hide ? 'Hidden' : 'No longer hidden') : `${countOf(paths.length, 'item', 'items')} ${hide ? 'hidden' : 'no longer hidden'}`;
    notify(failed > 0 ? { message: `${countOf(failed, 'item was', 'items were')} left as before: only its owner hides or shows it.`, color: 'yellow' } : { message: what });
    return failed < paths.length;
  } catch (error) {
    notify({ message: error instanceof Error ? error.message : String(error), color: 'red' });
    return false;
  } finally {
    noteSharingChanged(paths[0], { inPlace });
  }
}

const parentOf = (path: string): string | undefined => {
  const cut = path.lastIndexOf('/');
  return cut > 0 ? path.slice(0, cut) : undefined;
};

/**
 * What a node that has its own access keeps it apart from: the node holding it, whose changes no
 * longer reach it. A plain folder directly inside a typed node — an album's `files` — is that node's
 * content, so a file in it is held by the album rather than by the folder. Undefined at the root.
 */
export async function findShareHolder(path: string): Promise<AccessInfo | undefined> {
  const parent = parentOf(path);
  if (!parent) return undefined;
  const above = await execCommand<AccessInfo>(`access-info ${shq(parent)}`);
  const grandparent = parentOf(parent);
  if (above.type === 'directory' && grandparent) {
    const owner = await execCommand<AccessInfo>(`access-info ${shq(grandparent)}`);
    if (owner.type !== 'directory') return owner;
  }
  return above;
}

/**
 * Make `paths` not private: a file shared as what holds it is, its album say, and changed with it
 * again; a folder or an album (`container`) the configured default sharing, alone, its owner kept.
 * Hidden or not, it stays as it was. Says what it did, or why not.
 */
export async function makeNotPrivate(paths: string[], { container = false, inPlace = false }: { container?: boolean; inPlace?: boolean } = {}): Promise<void> {
  if (paths.length === 0) return;
  try {
    let failed = 0;
    if (container) {
      for (const path of paths) {
        const info = await execCommand<AccessInfo>(`access-info ${shq(path)}`);
        const groupname = info.groups.find((group) => group.gid === info.default.gid)?.groupname ?? info.default.groupName;
        if (!groupname) throw new Error('the default sharing names no group');
        failed += (await execCommand<AccessSetResult>(buildDefaultSharingCommand(path, groupname, info.default.mode))).failed;
      }
    } else {
      // Files in one folder share a holder; each folder's is asked once.
      const byParent = new Map<string, string[]>();
      for (const path of paths) byParent.set(parentOf(path) ?? '/', [...byParent.get(parentOf(path) ?? '/') ?? [], path]);
      for (const files of byParent.values()) {
        const holder = await findShareHolder(files[0]);
        if (!holder) throw new Error('nothing holds it to share it like');
        failed += (await execCommand<AccessSetResult>(buildReferenceCommand(files, holder.path))).failed;
      }
    }
    noteSharingChanged(paths[0], { inPlace });
    notify(
      failed > 0
        ? { message: `${countOf(failed, 'item was', 'items were')} left private: you cannot change them.`, color: 'yellow' }
        : { message: paths.length === 1 ? 'No longer private' : `${countOf(paths.length, 'item is', 'items are')} no longer private` },
    );
  } catch (error) {
    noteSharingChanged(paths[0], { inPlace });
    notify({ message: error instanceof Error ? error.message : String(error), color: 'red' });
  }
}
