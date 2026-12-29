import { useEffect, useRef } from 'react';

/** Where a key is somebody's text, or a menu's own selection key. */
const leftAlone = (target: Element): boolean =>
  target instanceof HTMLInputElement ||
  target instanceof HTMLTextAreaElement ||
  target instanceof HTMLSelectElement ||
  (target instanceof HTMLElement && target.isContentEditable) ||
  target.closest('[role="menu"], [role="menuitem"]') !== null;

/** In a video player, or on the frame around one. */
const atPlayer = (target: Element): boolean => target.closest('[data-video-player]') !== null || target.querySelector('[data-video-player]') !== null;

/**
 * Space and `k` play and pause a recording while the focus is on the page itself or on what is the
 * player's: the video player and the frame around it, unless `mine` says otherwise.
 *
 * Taken from the buttons there too: a fullscreen surface's focus trap puts the focus on its
 * first button as it opens, often Close, and a Space left to that button would
 * close the page instead of starting the video. The keyup is cancelled with the keydown, because
 * a button fires its click on Space's keyup.
 *
 * Off (`enabled` false) while a dialog over the player has the keys. The frame counts because a click
 * on the picture, which nothing takes the focus for, puts it on the nearest focusable ancestor.
 */
export function usePlayPauseKey(toggle: () => void, enabled = true, mine: (target: Element) => boolean = atPlayer): void {
  const toggleRef = useRef(toggle);
  toggleRef.current = toggle;
  const mineRef = useRef(mine);
  mineRef.current = mine;

  useEffect(() => {
    if (!enabled) return;
    let held: string | null = null;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      if (event.code !== 'Space' && event.key !== 'k') return;
      const { target } = event;
      const page = target === document.body || target === document.documentElement;
      if (!page && !(target instanceof Element && !leftAlone(target) && mineRef.current(target))) return;
      event.preventDefault();
      held = event.code;
      // Held down, the key repeats; one press is one toggle.
      if (!event.repeat) toggleRef.current();
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (held === null || event.code !== held) return;
      held = null;
      event.preventDefault();
    };

    globalThis.addEventListener('keydown', onKeyDown);
    globalThis.addEventListener('keyup', onKeyUp);
    return () => {
      globalThis.removeEventListener('keydown', onKeyDown);
      globalThis.removeEventListener('keyup', onKeyUp);
    };
  }, [enabled]);
}
