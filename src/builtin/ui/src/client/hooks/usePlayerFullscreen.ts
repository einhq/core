import { type RefObject, useCallback, useEffect, useState } from 'react';

/**
 * The player alone in fullscreen: the element in `ref`, with its own controls and subtitles, and
 * nothing of the page around it; or with `wholePage` the page itself, for a player that fills it,
 * which keeps the page's menus and dialogs in sight.
 *
 * `fullscreen` is whether that element is the one in fullscreen. A player alone in it takes the
 * fullscreen with it when it goes, as the browser ends one whose element leaves the document.
 */
export function usePlayerFullscreen(ref: RefObject<HTMLElement | null>, wholePage = false): { fullscreen: boolean; toggle: () => void } {
  const [fullscreen, setFullscreen] = useState(false);

  useEffect(() => {
    const sync = () => {
      const element = wholePage ? document.documentElement : ref.current;
      setFullscreen(element !== null && document.fullscreenElement === element);
    };
    sync();
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, [ref, wholePage]);

  const toggle = useCallback(() => {
    const element = wholePage ? document.documentElement : ref.current;
    if (!element) return;
    // Refused without a gesture or by policy: nothing to undo.
    if (document.fullscreenElement === element) void document.exitFullscreen().catch(() => undefined);
    else void element.requestFullscreen?.().catch(() => undefined);
  }, [ref, wholePage]);

  return { fullscreen, toggle };
}
