import { Button, Menu } from '@mantine/core';
import { IconLockAccess } from '@tabler/icons-react';
import { openAccessModal, type ShareLinkOptions } from '@ein/ui/signals';

export type AccessButtonProps = {
  path: string;
  compact?: boolean;
  /** Draw as an overflow-menu item instead of a persistent header button. */
  menuItem?: boolean;
  /** How a link made in the dialog opens the node, when the page says: at its own page, its sockets joined (a game's). */
  link?: ShareLinkOptions;
};

/**
 * Opens the access dialog for one node.
 *
 * Only asks for the dialog; `AccessModalHost` draws it at the app root. The
 * dialog reads nothing until it is opened, so a page can carry this next to its
 * title without paying for a user and group listing it may never show.
 */
export function AccessButton({ path, compact, menuItem = false, link }: AccessButtonProps) {
  const open = () => openAccessModal(path, link);

  return menuItem ? <Menu.Item leftSection={<IconLockAccess size={16} />} onClick={open}>Access</Menu.Item> : (
    <Button
      variant='light'
      size={compact ? 'compact-sm' : 'sm'}
      leftSection={<IconLockAccess size={compact ? 14 : 16} />}
      onClick={open}
    >
      Access
    </Button>
  );
}
