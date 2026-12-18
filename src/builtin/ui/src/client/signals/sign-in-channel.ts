/**
 * What one tab of this browser tells the others about the sign-in they share through its cookie.
 */

import { withoutFullscreenSearch } from '../lib/fullscreen-search.ts';

/** Where the tabs of this browser say that its sign-in changed, which every tab shares through the cookie. */
const SIGN_IN_CHANNEL = 'ein-sign-in';

/** A private group was turned off in the sign-in: what it held must leave every tab of it. */
type SignInChange = { privateGroupOff: string };

/** Tell the other tabs of this browser that the sign-in changed (`watchSignInChanges`). */
export const announceSignInChange = (change: SignInChange): void => {
  if (typeof BroadcastChannel === 'undefined') return;
  const channel = new BroadcastChannel(SIGN_IN_CHANNEL);
  channel.postMessage(change);
  channel.close();
};

/**
 * Load the page again once a private group is off, without what it showed full screen: a viewer or a
 * slideshow there may stand on something the group held, which would stay open on its name.
 */
export function reloadWithoutPrivate(): void {
  const { pathname, search, hash } = globalThis.location;
  const plain = withoutFullscreenSearch(search);
  if (plain === search) globalThis.location.reload();
  else globalThis.location.replace(`${pathname}${plain}${hash}`);
}

/**
 * Load this tab again when another tab of the browser turns a private group off: its pages, a viewer
 * and a running slideshow among them, may show what the group held (`reloadWithoutPrivate`). Returns
 * what stops listening.
 */
export function watchSignInChanges(): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  const channel = new BroadcastChannel(SIGN_IN_CHANNEL);
  channel.onmessage = (event: MessageEvent<SignInChange>) => {
    if (event.data?.privateGroupOff) reloadWithoutPrivate();
  };
  return () => channel.close();
}
