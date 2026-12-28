/**
 * Over other dialogs, for one mounted at the app root and opened from any of them. Dialogs of one
 * height stand in the order they were first opened, and one at the root stays mounted.
 */
export const OVER_DIALOGS_Z = 'calc(var(--mantine-z-index-modal) + 1)';
