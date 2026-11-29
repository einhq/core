import { signal } from '@preact/signals-react';

/**
 * The node whose sharing dialog is open, or `null` when none is.
 *
 * The dialog is held here rather than beside the control that opens it because
 * that control is usually a `Menu.Item`: Mantine unmounts a menu's dropdown
 * when it closes, so a dialog rendered next to the item would be torn down by
 * the same click that opens it.
 */
export const shareModalPath = signal<string | null>(null);

/**
 * How a link made in the dialog opens the node, when the page that opened it says: at its own page,
 * with the sockets under it to connect to (`share-link create --page --sockets`), and what the
 * dialog calls it. A game's page shares its folder so.
 */
export type ShareLinkOptions = { page: string; sockets?: boolean; noun?: string };

/** The link options the open dialog makes links with, when its page gave any. */
export const shareModalLink = signal<ShareLinkOptions | null>(null);

export function openShareModal(path: string, link?: ShareLinkOptions) {
  shareModalLink.value = link ?? null;
  shareModalPath.value = path;
}

export function closeShareModal() {
  shareModalPath.value = null;
}

/**
 * The node whose sharing changed last, and when: a page showing how something is shared — the
 * album's chip — reads it again when it names a node the page shows, or one above it.
 */
export const sharingChanged = signal<{ path: string; at: number } | null>(null);

export function noteSharingChanged(path: string) {
  sharingChanged.value = { path, at: Date.now() };
}
