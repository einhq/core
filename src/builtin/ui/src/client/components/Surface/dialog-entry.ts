/**
 * The history entry an open dialog is on a phone (`useBackCloses`): how it is told from the page's own, and how the
 * page beneath it is replaced.
 */
import { navigatePage, onPageChange, pageLocation, pageNavigating } from '../../signals/module-ui.ts';

/** How many dialogs a history entry holds open, in its state: none for an entry without one. */
export const DIALOGS_KEY = 'dialogs';

export const dialogsOf = (state: unknown): number => {
  const count = state && typeof state === 'object' ? (state as Record<string, unknown>)[DIALOGS_KEY] : undefined;
  return typeof count === 'number' ? count : 0;
};

/**
 * Open `to` in place of the page a dialog is over, and close the dialog. On a phone it steps back off
 * the dialog's own entry first, which closes it, so that it is the page's entry that is replaced.
 */
export function replacePageBeneath(to: string, close: () => void): void {
  const depth = dialogsOf(pageLocation()?.state);
  if (depth === 0) {
    navigatePage(to, { replace: true });
    close();
    return;
  }
  const unsubscribe = onPageChange((now, action) => {
    if (action !== 'POP' || pageNavigating() || dialogsOf(now.state) >= depth) return;
    unsubscribe();
    // Once the router is done with the step back: a navigation begun while it tells of one does not reach the URL.
    queueMicrotask(() => navigatePage(to, { replace: true }));
  });
  navigatePage(-1);
}
