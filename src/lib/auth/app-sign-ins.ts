/**
 * Sign-ins an app has asked for and nobody has answered yet: Nextcloud's apps open a page of EiN's
 * in the phone's browser and ask again and again with a token of their own until the person there
 * has let them in. What is kept of one is who asked and what was answered, in memory alone and for
 * twenty minutes; the app password is made when the app comes for it (`take`), so none is kept
 * readable and none is left over from a sign-in the app gave up.
 *
 * The page's token and the app's are two, so whoever sees the page's address cannot take the
 * password, and the app cannot answer for the person.
 */

import type { AppUploads } from '../../vfs/types/user.ts';
import { newToken } from '../token/mod.ts';
import { addressBucket } from './sign-in-throttle.ts';

/** How long a sign-in waits for its answer, and then for the app to come for it. */
const WAITS_MS = 20 * 60_000;

/** The most that wait at once, and of them from one address (an IPv6 address by its /64). */
const MAX_WAITING = 500;
const MAX_FROM_ONE = 20;

/** What the person answered with: who the app may act as, what it is called, and where its uploads go. */
type AppSignInGrant = { username: string; uid: number; label: string; uploads?: AppUploads };

export type WaitingAppSignIn = {
  /** What the page's address carries. */
  token: string;
  /** What the app asks with. */
  poll: string;
  /** The app's `User-Agent`. */
  agent: string;
  /** The address the app asked from, when known. */
  from?: string;
  startedAt: number;
  expiresAt: number;
  grant?: AppSignInGrant;
};

/** The sign-ins that wait, by both their tokens. */
export class AppSignIns {
  readonly #waiting = new Map<string, WaitingAppSignIn>();
  readonly #byPoll = new Map<string, WaitingAppSignIn>();

  constructor(private readonly now: () => number = Date.now) {}

  /** A new sign-in to answer, or undefined when as many wait as may. */
  begin(agent: string, from?: string): WaitingAppSignIn | undefined {
    const now = this.now();
    for (const each of this.#waiting.values()) if (each.expiresAt <= now) this.#drop(each);
    const bucket = from === undefined ? undefined : addressBucket(from);
    const fromHere = [...this.#waiting.values()].filter((each) => (each.from === undefined ? undefined : addressBucket(each.from)) === bucket).length;
    if (this.#waiting.size >= MAX_WAITING || fromHere >= MAX_FROM_ONE) return undefined;
    const waiting: WaitingAppSignIn = { token: newToken(), poll: newToken(), agent, ...(from !== undefined ? { from } : {}), startedAt: now, expiresAt: now + WAITS_MS };
    this.#waiting.set(waiting.token, waiting);
    this.#byPoll.set(waiting.poll, waiting);
    return waiting;
  }

  /** The sign-in the page's `token` is for, while it waits. */
  find(token: string): WaitingAppSignIn | undefined {
    const waiting = this.#waiting.get(token);
    return waiting && waiting.expiresAt > this.now() ? waiting : undefined;
  }

  /** Let the app in as `grant` says; false when the sign-in waits no more or was answered already. */
  allow(token: string, grant: AppSignInGrant): boolean {
    const waiting = this.find(token);
    if (!waiting || waiting.grant) return false;
    waiting.grant = grant;
    return true;
  }

  /** Forget the sign-in: the app that asked is never let in with it. */
  refuse(token: string): void {
    const waiting = this.#waiting.get(token);
    if (waiting) this.#drop(waiting);
  }

  /** What the person answered the app that asks with `poll`, once; undefined until they have. */
  take(poll: string): AppSignInGrant | undefined {
    const waiting = this.#byPoll.get(poll);
    if (!waiting?.grant || waiting.expiresAt <= this.now()) return undefined;
    this.#drop(waiting);
    return waiting.grant;
  }

  #drop(waiting: WaitingAppSignIn): void {
    this.#waiting.delete(waiting.token);
    this.#byPoll.delete(waiting.poll);
  }
}

/** The sign-ins waiting in this process: the server begins them and the shell's `app-sign-in` answers them. */
export const appSignIns = new AppSignIns();

/** An app as its `User-Agent` tells it apart. */
type SignInApp = {
  kind: 'android' | 'ios' | 'desktop' | 'other';
  /** What the app is called, for whoever is asked to let it in. */
  name: string;
  /** What the app calls the folder it uploads a phone's photos into unless told otherwise, at the top of its files. */
  uploadNames: string[];
};

/**
 * The app `agent` names. Nextcloud's app for Android uploads into `/InstantUpload`, some builds of it into
 * `/AutoUpload`; the one for iPhone and iPad into `/Photos`.
 */
export const signInApp = (agent: string): SignInApp => {
  if (/nextcloud-android/i.test(agent)) return { kind: 'android', name: 'Nextcloud for Android', uploadNames: ['InstantUpload', 'AutoUpload'] };
  if (/nextcloud-ios/i.test(agent)) return { kind: 'ios', name: 'Nextcloud for iPhone and iPad', uploadNames: ['Photos'] };
  if (/mirall/i.test(agent)) return { kind: 'desktop', name: 'Nextcloud for computers', uploadNames: [] };
  return { kind: 'other', name: 'An app', uploadNames: [] };
};
