import { signal } from '@preact/signals-react';

/**
 * Cache-busting tokens for the derivatives of a given file.
 *
 * Rotating or mirroring a file rewrites its renditions in place — same URLs, new bytes.
 * The server gives renditions a freshness lifetime (`Cache-Control`), which is what stops
 * every grid tile and every hover preview costing a round trip; the cost is that the
 * session which *caused* a regeneration would otherwise keep seeing the old picture until
 * that lifetime ran out. So the side that knows a file changed says so, and every URL for
 * it gains a `?v=`.
 *
 * That counter lives in one tab. A list that knows a version of the bytes themselves (a face crop's
 * checksum) hands it on as `MediaItem.version`, and `versionOfItem` puts both on the URL (`versionedUrl`), so every
 * browser asks for the new bytes once the list is read again.
 *
 * Module-level, as `lib/aspect-cache.ts` is, because the lightbox and the grid behind it
 * need the same answer about the same path. Unlike that one it is a signal, because a bump has to re-render tiles and
 * nothing else would. One signal for every path is fine — bumps happen on a rotate, not
 * on scroll.
 */
const versions = signal<Record<string, number>>({});

/** Note that `path`'s derivatives have been regenerated. */
export function bumpDerivativeVersion(path: string): void {
  versions.value = { ...versions.value, [path]: (versions.value[path] ?? 0) + 1 };
}

/**
 * Current token for a path, 0 when its derivatives have not changed this session.
 *
 * Reads the signal, so a component calling this during render subscribes to it.
 */
export function versionOf(path: string): number {
  return versions.value[path] ?? 0;
}

/** What goes on a URL: the tab's counter, or a version of the bytes with the counter after it. */
export type VersionToken = number | string;

/**
 * The token for an item: its bytes' version (`MediaItem.version`) when the list gave one, with
 * this tab's counter for its path after it, so a change this tab made shows before the list is
 * read again.
 */
export function versionOfItem(item: { path: string; version?: string }): VersionToken {
  const bumps = versionOf(item.path);
  if (!item.version) return bumps;
  return bumps === 0 ? item.version : `${item.version}.${bumps}`;
}

/** Append the token to a URL. A token of 0 or '' leaves the URL untouched, so nothing is busted by default. */
export function withVersion(url: string, token: VersionToken): string {
  return !token || !url ? url : `${url}${url.includes('?') ? '&' : '?'}v=${encodeURIComponent(token)}`;
}

/** `withVersion` across every candidate of a srcset, keeping the `w` descriptors. */
export function srcSetWithVersion(srcSet: string | undefined, token: VersionToken): string | undefined {
  if (!srcSet || !token) return srcSet;

  return srcSet
    .split(', ')
    .map((entry) => {
      const [url, descriptor] = entry.split(' ');
      return `${withVersion(url, token)} ${descriptor}`;
    })
    .join(', ');
}

/** `url` with `item`'s token (`versionOfItem`): the URL of one file whose list may give a version of its bytes. */
export function versionedUrl(url: string, item: { path: string; version?: string }): string {
  return withVersion(url, versionOfItem(item));
}

/** Append the tab's counter to a URL. A token of 0 leaves the URL untouched. */
export function bust(url: string, token: number): string {
  return withVersion(url, token);
}

/** `bust` across every candidate of a srcset, keeping the `w` descriptors. */
export function bustSrcSet(srcSet: string | undefined, token: number): string | undefined {
  return srcSetWithVersion(srcSet, token);
}
