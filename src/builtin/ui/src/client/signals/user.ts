import { computed, signal } from '@preact/signals-react';
import { execCommand, OfflineError } from './shell-client.ts';
import { forgetReader, keepFor, readerOf } from './offline.ts';
import { openRoute } from './module-ui.ts';
import { resetTerminalWorkspace } from './terminal.ts';
import { shq } from '../lib/shquote.ts';
import { shareLinkUrl } from '../lib/share-link.ts';
import { exchangeHandover, handoversHereOver } from './session-handover.ts';
import { announceSignInChange, reloadWithoutHidden } from './sign-in-channel.ts';
import type { HeldShareLink, HiddenShown, SessionHandover, ShareLinkOpened, SignedIn, SignedOut, SignInShownAs, UserElevated, Whoami } from '@ein/api';

/**
 * Current authenticated user as `user-whoami` answers (null if not logged in)
 */
export const currentUser = signal<Whoami | null>(null);

/** Whether someone is signed in, rather than the guest. */
export const isAuthenticated = computed(() => currentUser.value !== null);

/**
 * Whether the reader may change anything at all: signed in, and not showing things as a group
 * (`show-as --session`), which writes nothing but a device's controls. What only writes — a
 * **New** button, a heart, an upload — is offered by it.
 */
export const mayWrite = computed(() => currentUser.value !== null && currentUser.value.showAs === undefined);

/**
 * Whether this sign-in shows hidden things (`hidden on`): off at sign-in, so hidden media shows only
 * once the account's password is given again.
 */
export const hiddenShown = computed(() => currentUser.value?.seesHidden === true);

/**
 * Whether the administrator opens the archive to the guest (`CFG_GUEST_BROWSING`): a visitor who
 * has not signed in then browses what is shared with everyone, rather than being sent to sign in.
 */
export const guestBrowsing = signal(false);

/** The address people outside reach EiN at (`CFG_PUBLIC_URL`), when the administrator gave one. */
export const publicUrl = signal<string | undefined>(undefined);

/** Where a link handed to someone else is made: the public address, else the one this page is on. */
export const linkOrigin = computed(() => publicUrl.value ?? globalThis.location.origin);

/** The whole address of the share link `token`, made at `linkOrigin`, for handing on. */
export const shareLinkAddress = (token: string): string => shareLinkUrl(linkOrigin.value, token);

/**
 * The share link this browser opened last, while it still opens something — a session holds one at
 * most: a visitor who has not signed in sees what it opens, wherever visitors may not browse otherwise.
 */
export const heldLinks = signal<HeldShareLink[]>([]);

/** Someone held to what their share link opens: not signed in, where visitors may not browse. */
export const linkVisitor = computed(() => !isAuthenticated.value && !guestBrowsing.value && heldLinks.value.length > 0);

/** The page the held link opens; empty when no installed page shows it. */
export const heldLinkRoutes = computed(() =>
  heldLinks.value.flatMap((link) => {
    const route = link.route ?? openRoute(link.type, link.path);
    return route ? [{ ...link, route }] : [];
  })
);

/**
 * Open a share link in this browser's session. The caller then loads the page it opens afresh: what
 * was read so far was read without it.
 */
export async function openShareLink(token: string): Promise<ShareLinkOpened> {
  return await execCommand<ShareLinkOpened>(`share-link open ${shq(token)} --session`);
}

/**
 * Whether the auth check could not be answered: EiN is out of reach and this device kept nothing of
 * it, so there is no one to draw the page for.
 */
export const authOutOfReach = signal(false);

/**
 * Check current auth status by calling whoami, and keep what the page reads for whoever it is
 * (`keepFor`). Out of reach, the answer this device kept says who last read here.
 */
export async function checkAuth(): Promise<void> {
  authOutOfReach.value = false;
  try {
    const result = await execCommand<Whoami>('user-whoami');

    if (result.username !== 'guest') {
      currentUser.value = result;
    } else {
      currentUser.value = null;
    }
    guestBrowsing.value = result.guestBrowsing === true;
    publicUrl.value = result.publicUrl;
    heldLinks.value = result.links ?? [];
    void keepFor(readerOf(result));
  } catch (error) {
    currentUser.value = null;
    guestBrowsing.value = false;
    publicUrl.value = undefined;
    heldLinks.value = [];
    authOutOfReach.value = error instanceof OfflineError;
  }
}

/**
 * Take up the cookie of the session's new secret, which a sign-in, an elevation and a sign-out each
 * give it, so a cookie someone planted in this browser before is left behind (`POST /__session`).
 * Until then the browser's cookie names the session under its old secret, which signs in nothing. Answers whether
 * the token was taken.
 */
async function takeHandover({ handover }: SessionHandover, opts?: { brief: boolean }): Promise<boolean> {
  if (!handover) return false;
  return await exchangeHandover(handover, opts);
}

/**
 * Take up the session's new secret that a command in one of this browser's terminals gave it
 * (`login --session`, `user-elevate --session`, `hidden --session`, `show-as --session`…), whose text answer carries
 * no token, then load the page again as the account menu does after the same change. Hidden things
 * hidden again have every other tab of the browser load again too, without what they showed.
 */
export async function takeTerminalHandover(handover: string): Promise<void> {
  const wasShown = hiddenShown.value;
  // Only a token the session holds is taken: terminal output that merely looks like one changes nothing.
  if (!await takeHandover({ handover })) return;
  // The next command of the same line may have changed the sign-in again, and loading the page would cut its handover short.
  await handoversHereOver();
  const nowShown = (await execCommand<HiddenShown>('hidden').catch(() => ({ on: false }))).on;
  if (!wasShown || nowShown) {
    globalThis.location.reload();
    return;
  }
  announceSignInChange({ hiddenOff: true });
  reloadWithoutHidden();
}

/**
 * Sign this session in. The caller then loads the page again: everything read so far — the
 * navigation, the settings, what the pages hold — was read as the guest. Rejects when the sign-in's
 * token was not taken, as when another tab signed the browser in before it was: the page loaded again
 * would then show someone else, or the guest.
 *
 * Every password here goes on stdin, as `-`: a command line is what `ps` shows, and everyone
 * holding the same share link shares a uid.
 */
export async function login(username: string, password: string): Promise<void> {
  const signedIn = await execCommand<SignedIn>(`login --session ${shq(username)} -`, { stdin: password });
  if (!await takeHandover(signedIn)) throw new Error('The sign-in could not be finished. Load the page again and retry.');
}

/**
 * Sign this session out, back to the guest. The caller then loads the page again, as after
 * `login`.
 *
 * The server ends this session's terminals; the tabs stored for this browser
 * tab go too, so they are not reopened as fresh shells under the old titles. What this device kept
 * to read without a connection goes as well.
 */
export async function logout(): Promise<void> {
  try {
    // Not tried for long: the session is the guest's by now, and what is on screen and kept here goes at once
    await takeHandover(await execCommand<SignedOut>('logout --session'), { brief: true });
  } catch {
    // Ignore errors
  }
  currentUser.value = null;
  resetTerminalWorkspace();
  await forgetReader();
}

/**
 * Make this session's sign-in an administrator's (`user-elevate`), for a member of the `sudo` group
 * who entered their `password` again. The caller then loads the page again: the navigation, the
 * settings and the access ids were read without it.
 */
export async function elevate(password: string): Promise<void> {
  await takeHandover(await execCommand<UserElevated & SessionHandover>('user-elevate --session --password=-', { stdin: password }));
}

/** Make this session's sign-in no longer an administrator's; the caller loads the page again, as after `elevate`. */
export async function leaveElevation(): Promise<void> {
  await takeHandover(await execCommand<UserElevated & SessionHandover>('user-elevate --off --session'));
}

/**
 * Show hidden things in this session's sign-in, with the account's `password` again
 * (`hidden on --session`). The caller then loads the page again, which reads them.
 */
export async function showHidden(password: string): Promise<void> {
  await takeHandover(await execCommand<HiddenShown & SessionHandover>('hidden on --session --password=-', { stdin: password }));
}

/**
 * Hide hidden things again in this session's sign-in, which needs no password, and have every other
 * tab of it load again. The caller then loads the page again too.
 */
export async function hideHidden(): Promise<void> {
  await takeHandover(await execCommand<HiddenShown & SessionHandover>('hidden off --session'));
  announceSignInChange({ hiddenOff: true });
}

/**
 * Make this session's sign-in show things as the group `groupname` (`show-as --session`): every page
 * and terminal of it reads only what the group may read too, and writes nothing, until it is stopped
 * with the password. The caller then loads the page again, which reads what the group sees.
 */
export async function showAsGroup(groupname: string): Promise<void> {
  await takeHandover(await execCommand<SignInShownAs & SessionHandover>(`show-as --session ${shq(groupname)}`));
}

/**
 * Make this session's sign-in show all the account may see again, with its `password`
 * (`show-as --off --session`). The caller then loads the page again.
 */
export async function stopShowingAs(password: string): Promise<void> {
  await takeHandover(await execCommand<SignInShownAs & SessionHandover>('show-as --off --session --password=-', { stdin: password }));
}

export async function updateUser(username: string, name: string, description: string): Promise<void> {
  await execCommand(`user-update ${shq(username)} --name=${shq(name)} --description=${shq(description)}`);

  await checkAuth();
}

/** Both passwords on stdin, the current one's line first. */
export async function changePassword(username: string, oldPassword: string, newPassword: string): Promise<void> {
  await execCommand(`user-passwd ${shq(username)} --old-password=- --new-password=-`, { stdin: `${oldPassword}\n${newPassword}` });
  await checkAuth();
}
