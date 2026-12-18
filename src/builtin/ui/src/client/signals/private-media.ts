/**
 * Private media (EIN-2040): a node at `PRIVATE_MEDIA_MODE` in a private group, which its owner sees
 * only while they have that group on. Making something private asks first (`MakePrivateHost`), since
 * with the group off it is gone from the page until the group is turned on with the password; making
 * it not private gives it the sharing it would have had.
 */

import { signal } from '@preact/signals-react';
import type { AccessInfo, AccessSetResult, NodeOwnership, PrivateGroupUse } from '@ein/api';
import { countOf } from '../lib/count-of.ts';
import { buildDefaultSharingCommand, buildReferenceCommand, isPrivateMedia } from '../lib/share.ts';
import { shq } from '../lib/shquote.ts';
import { notify } from './notify.ts';
import { noteSharingChanged } from './share.ts';
import { execCommand } from './shell-client.ts';
import { privateGroupOf, privateGroups } from './user.ts';

/** What a private group is called where it is offered: its title, or its name. */
export const privateGroupName = (group: Pick<PrivateGroupUse, 'groupname' | 'title'>): string => group.title ?? group.groupname;

/** What is to be made private, and what to do once it is. */
export type MakePrivateRequest = {
  paths: string[];
  /** A folder or an album: it alone is changed, and what it holds is hidden with it. */
  container?: boolean;
  /** What it is called in the dialog's title: `this photo`, `3 photos`, `this album`. */
  noun: string;
  /** Called once it is private, with whether its group is on, so it still shows. */
  onDone?: (shown: boolean) => void;
};

/** The request the make-private dialog is open for, or null. */
export const makePrivateRequest = signal<MakePrivateRequest | null>(null);

/** Ask to make `paths` private: the dialog says what follows and, for someone in several private groups, which. */
export function openMakePrivate(request: MakePrivateRequest): void {
  makePrivateRequest.value = request;
}

/** Whether the signed-in account may make anything private: it is in a private group. */
export const mayMakePrivate = (): boolean => privateGroups.value.length > 0;

/** Whether a node is private media in a private group of the signed-in account, as its ownership says. */
export const isOwnPrivateMedia = (ownership: Pick<NodeOwnership, 'mode' | 'gid'> | undefined): boolean =>
  ownership !== undefined && isPrivateMedia(ownership, privateGroups.value.map((group) => group.gid));

/** The private group a node is private media in, when it is one of the signed-in account's. */
export const privateMediaGroup = (ownership: Pick<NodeOwnership, 'mode' | 'gid'> | undefined) => isOwnPrivateMedia(ownership) ? privateGroupOf(ownership?.gid) : undefined;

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
 * Either way the owner has their bits back. Says what it did, or why not.
 */
export async function makeNotPrivate(paths: string[], { container = false }: { container?: boolean } = {}): Promise<void> {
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
    noteSharingChanged(paths[0]);
    notify(
      failed > 0
        ? { message: `${countOf(failed, 'item was', 'items were')} left private: you cannot change them.`, color: 'yellow' }
        : { message: paths.length === 1 ? 'No longer private' : `${countOf(paths.length, 'item is', 'items are')} no longer private` },
    );
  } catch (error) {
    noteSharingChanged(paths[0]);
    notify({ message: error instanceof Error ? error.message : String(error), color: 'red' });
  }
}
