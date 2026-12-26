/**
 * The control to focus again once a dialog asked for now has closed: the focused one, or, when that
 * stands in an open menu or popover, which closes as the dialog opens, the control the dropdown
 * belongs to (the one that names it in `aria-controls`). Null when nothing has focus.
 */
export function focusToReturnTo(): HTMLElement | null {
  let control = document.activeElement as HTMLElement | null;
  for (;;) {
    const dropdown = control?.closest('[role=menu][id], [role=dialog][id]');
    const owner = dropdown && document.querySelector<HTMLElement>(`[aria-controls="${CSS.escape(dropdown.id)}"]`);
    if (!owner || dropdown.contains(owner)) break;
    control = owner;
  }
  return control === document.body ? null : control;
}
