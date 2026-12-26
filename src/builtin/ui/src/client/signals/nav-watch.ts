import { computed, effect } from '@preact/signals-react';
import { loadNav, uiNav } from './nav.ts';
import { type NodeEventMessage, shellClientEpoch, subscribeNodes } from './shell-client.ts';

/** A run of writes to the navigation's files is read once. */
const NAV_SETTLE_MS = 300;

const folderOf = (path: string): string => path.slice(0, path.lastIndexOf('/'));

/** The folders to watch for changes of `files`, each once. */
export const navFolders = (files: readonly string[]): string[] => [...new Set(files.map(folderOf))].sort();

/**
 * Whether an event in a watched folder may have changed what one of `files` holds: one about the
 * file; one about the folder, which is told when a file leaves it for another and is alone told of
 * when it is removed with what it holds; or a move, which names only where the node went.
 */
export const changesNav = (event: Pick<NodeEventMessage, 'type' | 'path'>, files: readonly string[]): boolean =>
  event.type === 'moved' || files.includes(event.path) || files.some((file) => folderOf(file) === event.path);

/**
 * Read the navigation again when one of the files laid over the modules' entries is written, made
 * or removed (`UiNav.files`), and when the socket comes back, since a change made while it was away
 * was not heard of. Once, for the page's life.
 */
export function watchNav(): void {
  // As one string, so that a navigation read again from the same files keeps its subscriptions.
  const folders = computed(() => JSON.stringify(navFolders(uiNav.value.files ?? [])));
  let settle: ReturnType<typeof globalThis.setTimeout> | undefined;
  const reload = () => {
    globalThis.clearTimeout(settle);
    settle = globalThis.setTimeout(() => void loadNav(), NAV_SETTLE_MS);
  };
  let watchedEpoch: number | null = null;

  effect(() => {
    const epoch = shellClientEpoch.value;
    const watched = JSON.parse(folders.value) as string[];
    if (watched.length === 0) return;
    // A navigation drawn before the first connection is the one this device saved.
    if (epoch === 0) return void (watchedEpoch ??= 0);
    if (watchedEpoch !== null && watchedEpoch !== epoch) reload();
    watchedEpoch = epoch;

    let over = false;
    const disposers: (() => void)[] = [];
    for (const pathPrefix of watched) {
      subscribeNodes({ pathPrefix, recursive: false }, (event) => {
        if (changesNav(event, uiNav.peek().files ?? [])) reload();
      }).then((dispose) => {
        if (over) dispose();
        else disposers.push(dispose);
      }).catch(() => {
        // The socket is down again; its return subscribes afresh.
      });
    }
    return () => {
      over = true;
      for (const dispose of disposers) dispose();
    };
  });
}
