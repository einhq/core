import { Badge, Tooltip } from '@mantine/core';
import { useSignals } from '@preact/signals-react/runtime';
import { IconEyeOff, IconLock, IconLockAccess, IconWorld } from '@tabler/icons-react';
import type { NodeOwnership } from '@ein/api';
import { ownershipVisibility, type Visibility } from '../../lib/share.ts';
import { openShareModal } from '../../signals/share.ts';
import { privateGroupName, privateMediaGroup } from '../../signals/private-media.ts';
import { guestBrowsing } from '../../signals/user.ts';

/** Each visibility's word, colour, icon, and what it means. */
export const VISIBILITY = {
  public: { label: 'Public', color: 'green', Icon: IconWorld, explain: 'Anyone with its link, or any visitor, can see it without signing in' },
  restricted: { label: 'Restricted', color: 'orange', Icon: IconLockAccess, explain: 'Only some of the people with an account can see it' },
  private: { label: 'Private', color: 'red', Icon: IconLock, explain: 'Only its owner can see it' },
} as const;

/** Private media's word, colour and icon: it shows only while its private group, named after it, is on. */
const PRIVATE_MEDIA = { color: 'grape', Icon: IconEyeOff } as const;

/** What private media in the group `name` means. */
export const privateMediaExplain = (name: string): string => `Only the people in ${name} can see it, each only while they have ${name} turned on`;

/**
 * A visibility as a badge; nothing for the default, where every account sees it. `privateIn` names
 * the private group it is private media in, which it says in place of the visibility.
 */
export function VisibilityBadge({ visibility, privateIn }: { visibility: Visibility; privateIn?: string }) {
  if (privateIn) {
    return (
      <Badge variant='light' color={PRIVATE_MEDIA.color} leftSection={<PRIVATE_MEDIA.Icon size={12} />} style={{ textTransform: 'none' }}>
        Private, in {privateIn}
      </Badge>
    );
  }
  if (!visibility) return null;
  const { label, color, Icon } = VISIBILITY[visibility];
  return (
    <Badge variant='light' color={color} leftSection={<Icon size={12} />} style={{ textTransform: 'none' }}>
      {label}
    </Badge>
  );
}

/**
 * How visible a node is, in a word under its title — public, restricted, or private — and nothing
 * when every account sees it, as most things are; private media says the private group it is in,
 * which marks it while that group is on. Opens the sharing dialog, which says who exactly.
 */
export function SharingChip({ path, ownership }: { path: string; ownership: NodeOwnership }) {
  useSignals();
  const privateIn = privateMediaGroup(ownership);
  const visibility = ownershipVisibility(ownership, guestBrowsing.value);
  if (!visibility && !privateIn) return null;
  const { label, color, Icon, explain } = privateIn
    ? { label: `Private, in ${privateGroupName(privateIn)}`, ...PRIVATE_MEDIA, explain: privateMediaExplain(privateGroupName(privateIn)) }
    : VISIBILITY[visibility!];

  return (
    <Tooltip label={explain} withArrow>
      <Badge
        component='button'
        type='button'
        variant='light'
        color={color}
        leftSection={<Icon size={12} />}
        onClick={() => openShareModal(path)}
        style={{ cursor: 'pointer', textTransform: 'none' }}
      >
        {label}
      </Badge>
    </Tooltip>
  );
}
