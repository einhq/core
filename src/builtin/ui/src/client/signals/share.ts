import { signal } from '@preact/signals-react';

/**
 * The node whose access dialog is open, or `null` when none is.
 *
 * The dialog is held here rather than beside the control that opens it because
 * that control is usually a `Menu.Item`: Mantine unmounts a menu's dropdown
 * when it closes, so a dialog rendered next to the item would be torn down by
 * the same click that opens it.
 */
export const accessModalPath = signal<string | null>(null);

/**
 * How a link made in the dialog opens the node, when the page that opened it says: at its own page,
 * with the sockets under it to connect to (`share-link create --page --sockets`), and what the
 * dialog calls it. A game's page shares its folder so.
 */
export type ShareLinkOptions = { page: string; sockets?: boolean; noun?: string };

/** The link options the open dialog makes links with, when its page gave any. */
export const accessModalLink = signal<ShareLinkOptions | null>(null);

export function openAccessModal(path: string, link?: ShareLinkOptions) {
  accessModalLink.value = link ?? null;
  accessModalPath.value = path;
}

export function closeAccessModal() {
  accessModalPath.value = null;
}

/**
 * The node whose sharing changed last, and when: a page showing how something is shared — the
 * album's chip — reads it again when it names a node the page shows, or one above it. `inPlace` says
 * the list that made the change has updated the nodes it shows itself, so it need not be read again.
 */
export const sharingChanged = signal<{ path: string; at: number; inPlace?: boolean } | null>(null);

export function noteSharingChanged(path: string, opts: { inPlace?: boolean } = {}) {
  sharingChanged.value = { path, at: Date.now(), ...(opts.inPlace ? { inPlace: true } : {}) };
}
