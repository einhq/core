import { effect } from '@preact/signals-react';
import type { UiManifest } from '@ui/ui-cache';
import { UI_MANIFEST_PATH } from '@ui/ui-cache';
import { moduleDrawn, swapModuleBundles } from './module-swap.ts';
import { loadNav } from './nav.ts';
import { notifyProgress, type ProgressToast, toasts } from './notify.ts';
import { shellClientEpoch, subscribeNodes } from './shell-client.ts';

/**
 * Take in another UI when EiN serves one than the page runs (ein/core#1441): an open page keeps the
 * code it loaded, and the old shell or an old module's bundle against a newer EiN breaks in ways
 * nobody can tell apart from a bug.
 *
 * Other module bundles, after a module is installed or updated, are taken in place (EIN-2004): the
 * manifest and the navigation are read again and the changed modules' pages drawn again with their
 * new bundles, the page staying where it is (`swapModuleBundles`). A new shell, after EiN itself is
 * updated, or a change the page cannot take in place (a module's routes changed, one it drew went
 * away), loads the page again.
 *
 * It looks when the shell's socket comes back (an update restarts EiN), when the module manifest is
 * written, and when the page is shown again. A page that is hidden takes the change as it is shown
 * again, before it is used. A page in view takes a module's change at once when none of that
 * module's pages is drawn; otherwise, and for a new shell, a toast counts down to it, each further
 * change starting the count again, so a run of module installs is taken once; closing the toast puts
 * it off until the page is next shown or EiN changes again.
 */

/** How long the toast counts down before the page reloads. */
const RELOAD_AFTER_MS = 60_000;

/** A manifest's bundles, as a string that changes when any of them does: its runtime and each module's bundle and stylesheet. */
export const manifestBundles = (manifest: UiManifest): string =>
  JSON.stringify([manifest.runtime, ...Object.entries(manifest.modules).map(([module, entry]) => [module, entry.url, entry.css ?? '']).sort()]);

/** The shell bundle a document loads: its module script. */
const shellBundle = (doc: Document): string | null => doc.querySelector('script[type="module"][src]')?.getAttribute('src') ?? null;

/** The manifest whose module bundles the page runs: the first it read, then each it took in place. */
let pageManifest: UiManifest | null = null;
/** The manifest the page last read. */
let lastRead: UiManifest | null = null;

/** Called with each manifest the page reads; the first is the one the page runs, until it takes another in place. */
export const notePageManifest = (manifest: UiManifest): void => {
  lastRead = manifest;
  pageManifest ??= manifest;
};

/** The modules whose bundle or stylesheet differs between `from` and `to`, or that one has and the other not. */
export const changedModules = (from: UiManifest, to: UiManifest): string[] =>
  [...new Set([...Object.keys(from.modules), ...Object.keys(to.modules)])].filter((module) => {
    const [a, b] = [from.modules[module], to.modules[module]];
    return !a || !b || a.url !== b.url || (a.css ?? '') !== (b.css ?? '');
  }).sort();

/**
 * What EiN serves that this page does not run: `shell` for another shell or UI runtime, the modules
 * whose bundles changed, or null for nothing; undefined when it cannot be told (EiN is down or
 * restarting). The module bundles are compared only once the page has read a manifest; before
 * signing in it may not be able to.
 */
export const uiChanged = async (): Promise<'shell' | string[] | null | undefined> => {
  try {
    const page = await fetch('/', { cache: 'no-cache' });
    if (!page.ok) return undefined;
    const served = shellBundle(new DOMParser().parseFromString(await page.text(), 'text/html'));
    if (!served) return undefined;
    if (served !== shellBundle(document)) return 'shell';
    if (pageManifest === null) return null;
    const response = await fetch(`/file${UI_MANIFEST_PATH}`, { cache: 'no-cache' });
    if (!response.ok) return undefined;
    const manifest = await response.json() as UiManifest;
    if (manifest.runtime !== pageManifest.runtime) return 'shell';
    if (manifestBundles(manifest) === manifestBundles(pageManifest)) return null;
    return changedModules(pageManifest, manifest);
  } catch {
    return undefined;
  }
};

/** Take in the module bundles EiN serves now, in place, or load the page again when that cannot be done. */
let swapping: Promise<void> | null = null;
const takeModules = (): Promise<void> => {
  swapping ??= (async () => {
    stopCountdown();
    stale = null;
    if (!await swapModuleBundles()) return globalThis.location.reload();
    pageManifest = lastRead;
    await loadNav();
  })().finally(() => (swapping = null));
  return swapping;
};

/** Take in `change`: the modules in place, a new shell by loading the page again. */
const take = (change: 'shell' | string[]): void => {
  if (change === 'shell') {
    stopCountdown();
    globalThis.location.reload();
  } else void takeModules();
};

/** The toast counting down, while one is. */
let countdown: { toast: ProgressToast; deadline: number; timer: ReturnType<typeof globalThis.setInterval> } | null = null;
/** What changed that the page has not taken yet: it does as it is next shown. */
let stale: 'shell' | string[] | null = null;

const secondsLeft = (deadline: number): number => Math.max(0, Math.ceil((deadline - Date.now()) / 1000));

const stopCountdown = (): void => {
  if (!countdown) return;
  globalThis.clearInterval(countdown.timer);
  countdown.toast.dismiss();
  countdown = null;
};

/** Raise the toast counting down to taking in what `stale` says changed, or start its count again. */
const startCountdown = (): void => {
  const deadline = Date.now() + RELOAD_AFTER_MS;
  const shell = stale === 'shell';
  const what = stale === 'shell' || !stale ? 'EiN has' : `${stale.join(', ')} ${stale.length === 1 ? 'has' : 'have'}`;
  const message = (seconds: number) => `${what} been updated. This page ${shell ? 'reloads' : 'updates'} in ${seconds}\u00a0s.`;
  if (countdown) {
    countdown.deadline = deadline;
    countdown.toast.update({ message: message(secondsLeft(deadline)), progress: 1 });
    return;
  }
  const toast = notifyProgress({
    message: message(secondsLeft(deadline)),
    progress: 1,
    action: { label: shell ? 'Reload now' : 'Update now', onClick: () => stale && take(stale) },
  });
  const own = {
    toast,
    deadline,
    timer: globalThis.setInterval(() => {
      // Closed by hand: the reload waits for the page to be shown again, or for EiN to change again.
      if (!toasts.peek().some((each) => each.id === toast.id)) {
        globalThis.clearInterval(own.timer);
        if (countdown === own) countdown = null;
        return;
      }
      const left = own.deadline - Date.now();
      if (left > 0) return toast.update({ message: message(secondsLeft(own.deadline)), progress: left / RELOAD_AFTER_MS });
      // Run out while hidden: as the page is shown again.
      if (document.hidden) return;
      stopCountdown();
      if (stale) take(stale);
    }, 1000),
  };
  countdown = own;
};

let checking: Promise<void> | null = null;
let checkAgain = false;

/** Look whether EiN changed, one look at a time: a change while one runs is looked at after it. */
const check = (): Promise<void> => {
  if (checking) {
    checkAgain = true;
    return checking;
  }
  checking = (async () => {
    do {
      checkAgain = false;
      const change = await uiChanged();
      if (!change) continue;
      // A shell once changed stays what the page waits for; modules add up.
      stale = stale === 'shell' || change === 'shell' ? 'shell' : [...new Set([...(stale ?? []), ...change])].sort();
      if (document.hidden) stopCountdown();
      else if (stale !== 'shell' && !stale.some(moduleDrawn)) await takeModules();
      else startCountdown();
    } while (checkAgain);
  })().finally(() => (checking = null));
  return checking;
};

/** A run of writes to the manifest (`ui-build` over several modules) is looked at once. */
const MANIFEST_SETTLE_MS = 1000;

/** Start watching for a change of EiN's UI; once, for the page's life. */
export function watchUiUpdates(): void {
  // The socket comes back after EiN restarted, and the manifest is watched again on the new one:
  // a subscription dies with its socket.
  let unsubscribe: (() => void) | null = null;
  let settle: ReturnType<typeof globalThis.setTimeout> | undefined;
  let firstEpoch: number | null = null;
  effect(() => {
    const epoch = shellClientEpoch.value;
    if (epoch === 0) return;
    unsubscribe?.();
    unsubscribe = null;
    subscribeNodes({ pathPrefix: UI_MANIFEST_PATH, eventTypes: ['created', 'updated'] }, () => {
      globalThis.clearTimeout(settle);
      settle = globalThis.setTimeout(() => void check(), MANIFEST_SETTLE_MS);
    }).then((dispose) => {
      if (shellClientEpoch.peek() === epoch) unsubscribe = dispose;
      else dispose();
    }).catch(() => {
      // The socket is down again; its return subscribes afresh.
    });
    // The first connection is the page's own load: it runs what EiN serves.
    firstEpoch ??= epoch;
    if (epoch !== firstEpoch) void check();
  });

  // Shown again, the page has nothing on it in hand yet: a change is taken at once.
  document.addEventListener('visibilitychange', async () => {
    if (document.hidden) return;
    if (stale === 'shell') return take('shell');
    const change = await uiChanged();
    if (change === 'shell') take('shell');
    else if (change || stale) void takeModules();
  });
}
