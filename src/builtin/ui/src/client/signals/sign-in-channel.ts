/**
 * What one tab of this browser tells the others about the sign-in they share through its cookie.
 */

import { withoutFullscreenSearch } from '../lib/fullscreen-search.ts';

/** Where the tabs of this browser say that its sign-in changed, which every tab shares through the cookie. */
const SIGN_IN_CHANNEL = 'ein-sign-in';

/** Hidden things were hidden again in the sign-in: what they showed must leave every tab of it. */
type SignInChange = { hiddenOff: true };

/** A tab asks whether another is taking up the cookie of the sign-in's new secret, and one that is says so. */
type HandoverWord = { handover: 'asked' | 'underWay' };

/** How long a tab taking a handover has to say so: it may be busy, and may only now begin. */
const HANDOVER_ANSWER_MS = 1000;
/** The longest a handover is waited for: its token is worth nothing after a minute. */
const HANDOVER_WAIT_MS = 60_000;

/** Tell the other tabs of this browser that the sign-in changed (`watchSignInChanges`). */
export const announceSignInChange = (change: SignInChange): void => {
  if (typeof BroadcastChannel === 'undefined') return;
  const channel = new BroadcastChannel(SIGN_IN_CHANNEL);
  channel.postMessage(change);
  channel.close();
};

/**
 * Load the page again once hidden things are hidden, without what it showed full screen: a viewer or
 * a slideshow there may stand on something hidden, which would stay open on its name.
 */
export function reloadWithoutHidden(): void {
  const { pathname, search, hash } = globalThis.location;
  const plain = withoutFullscreenSearch(search);
  if (plain === search) globalThis.location.reload();
  else globalThis.location.replace(`${pathname}${plain}${hash}`);
}

/**
 * Load this tab again when another tab of the browser hides hidden things again: its pages, a
 * viewer and a running slideshow among them, may show them (`reloadWithoutHidden`). Returns
 * what stops listening.
 */
export function watchSignInChanges(): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  const channel = new BroadcastChannel(SIGN_IN_CHANNEL);
  channel.onmessage = (event: MessageEvent<SignInChange>) => {
    if (event.data?.hiddenOff) reloadWithoutHidden();
  };
  return () => channel.close();
}

/** Say to the other tabs, now and whenever one asks, that this one is taking a handover (`handoversElsewhereOver`), until what is returned is called. */
export function sayHandoverUnderWay(): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  const channel = new BroadcastChannel(SIGN_IN_CHANNEL);
  const say = () => channel.postMessage({ handover: 'underWay' } satisfies HandoverWord);
  channel.onmessage = (event: MessageEvent<Partial<HandoverWord>>) => {
    if (event.data?.handover === 'asked') say();
  };
  say();
  return () => channel.close();
}

/**
 * Wait until no tab of the browser says it is taking a handover: `answerMs` when none does,
 * `HANDOVER_WAIT_MS` at most. Answers whether one did. A tab closed or frozen halfway does not answer, so it is not waited for. A message rather than a Web Lock, which
 * a page over plain HTTP does not have.
 */
export async function handoversElsewhereOver(answerMs = HANDOVER_ANSWER_MS): Promise<boolean> {
  if (typeof BroadcastChannel === 'undefined') return false;
  const channel = new BroadcastChannel(SIGN_IN_CHANNEL);
  let underWay = false;
  let heard = false;
  channel.onmessage = (event: MessageEvent<Partial<HandoverWord>>) => {
    if (event.data?.handover === 'underWay') underWay = heard = true;
  };
  const giveUpAt = performance.now() + HANDOVER_WAIT_MS;
  try {
    do {
      underWay = false;
      channel.postMessage({ handover: 'asked' } satisfies HandoverWord);
      await new Promise((resolve) => globalThis.setTimeout(resolve, answerMs));
    } while (underWay && performance.now() < giveUpAt);
    return heard;
  } finally {
    channel.close();
  }
}
