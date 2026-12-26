import { effect } from '@preact/signals-react';
import { loginUrlFor } from '../lib/login-return.ts';
import { handoversHereOver, handoverUnderWay } from './session-handover.ts';
import { execCommand, shellClientEpoch } from './shell-client.ts';
import { handoversElsewhereOver } from './sign-in-channel.ts';
import { isAuthenticated } from './user.ts';
import type { Whoami } from '@ein/api';

/** How often at most a navigation or a failed picture asks the server again. */
const CHECK_INTERVAL_MS = 60_000;

/** When the server was last asked; the document's own response wrote the cookie at load. */
let lastCheck = Date.now();
let checking = false;

/** Whether the server says the cookie signs in nothing, for someone signed in whose tab is not taking up another. */
async function signedOut(): Promise<boolean> {
  const response = await fetch('/__session', { cache: 'no-store' });
  return response.status === 401 && isAuthenticated.value && !handoverUnderWay();
}

/** The account the shell's socket acts as. */
const whoSocketIs = async (): Promise<string> => (await execCommand<Whoami>('user-whoami')).username;

/**
 * Ask the server whether this browser's cookie still signs it in (`GET /__session`), for someone
 * signed in. The shell's socket keeps the access it opened with, but the pictures, downloads and
 * uploads are HTTP requests that carry the cookie, and the cookie dies a lifetime after it was last
 * written. The answer writes it again, so a page in use keeps it.
 *
 * When it no longer signs in — it expired while the page sat unused, or the session ended — the
 * page is loaded again on the login page: a new document gets the browser a new session to sign in,
 * where an in-page move would keep the old socket, still signed in. Signing in returns to the page
 * the reader was on.
 *
 * At most once a `CHECK_INTERVAL_MS` unless `force`d, and not while the page takes up the cookie of
 * a new secret (`handoverUnderWay`), when the old one signs in nothing. Another tab may be taking it
 * up, and a login page loaded then would replace the cookie it needs, so the server is asked once
 * more when no other tab is (`handoversElsewhereOver`, given `answerMs`). A socket opened meanwhile
 * with the old cookie is the guest's (`socketUser`), so the page then loads again to open its own.
 */
export async function checkSession(force = false, { answerMs, socketUser = whoSocketIs }: { answerMs?: number; socketUser?: () => Promise<string> } = {}): Promise<void> {
  if (!isAuthenticated.value || checking || handoverUnderWay()) return;
  if (!force && Date.now() - lastCheck < CHECK_INTERVAL_MS) return;
  checking = true;
  lastCheck = Date.now();
  try {
    if (!await signedOut()) return;
    await handoversElsewhereOver(answerMs);
    if (handoverUnderWay()) return;
    if (await signedOut()) {
      const { pathname, search, hash } = globalThis.location;
      globalThis.location.replace(loginUrlFor(pathname + search + hash));
    } else if (await socketUser() === 'guest' && isAuthenticated.value && !handoverUnderWay()) {
      globalThis.location.reload();
    }
  } catch {
    // Offline: the next check asks again.
  } finally {
    checking = false;
  }
}

/**
 * When another tab is taking a handover as this page loads, wait until it is over
 * (`handoversElsewhereOver`, given `answerMs`) and, as the guest, load the page again if the browser's
 * cookie signs it in by then. Asked before the page's socket opens, so that a handover over by the time
 * it has is heard of too. The page's own socket would stay the guest's, of a session the cookie no longer names.
 */
export async function joinSignInElsewhere(answerMs?: number): Promise<void> {
  try {
    // This tab's own is heard on the channel too, and is no reason to load again
    await handoversHereOver();
    if (!await handoversElsewhereOver(answerMs) || isAuthenticated.value) return;
    const { status } = await fetch('/__session', { cache: 'no-store' });
    if (status === 204 && !isAuthenticated.value && !handoverUnderWay()) globalThis.location.reload();
  } catch {
    // Offline: the page stays the guest's until it is loaded again.
  }
}

/**
 * Check the session whenever the reader may have been away or something failed to load for want of
 * it: when the tab is shown again, when a picture or a video fails, and when the shell's socket
 * comes back, which it does as the guest when its session ended meanwhile. Navigating checks too,
 * from the page frame. Returns the function that stops watching.
 */
export function watchSession(): () => void {
  const onVisible = () => {
    if (document.visibilityState === 'visible') void checkSession();
  };
  // A failed load does not bubble; it is caught on its way down.
  const onError = (event: Event) => {
    if (event.target instanceof HTMLImageElement || event.target instanceof HTMLMediaElement) void checkSession();
  };
  document.addEventListener('visibilitychange', onVisible);
  document.addEventListener('error', onError, true);
  const epoch = shellClientEpoch.peek();
  const stopEpoch = effect(() => {
    if (shellClientEpoch.value !== epoch) void checkSession(true);
  });
  return () => {
    document.removeEventListener('visibilitychange', onVisible);
    document.removeEventListener('error', onError, true);
    stopEpoch();
  };
}
