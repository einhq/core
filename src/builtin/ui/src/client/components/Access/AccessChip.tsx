import { Anchor, Badge, Group, Popover, Stack, Text, Tooltip } from '@mantine/core';
import { useSignals } from '@preact/signals-react/runtime';
import { IconEyeOff, IconLock, IconUsers, IconWorld } from '@tabler/icons-react';
import type { NodeOwnership } from '@ein/api';
import { displayName } from '../../lib/accounts.ts';
import { type Audience, audienceWords, otherGroups, ownershipAudience, ownershipVisibility, type Visibility } from '../../lib/share.ts';
import { useIdentities } from '../../hooks/useIdentities.ts';
import { openAccessModal } from '../../signals/share.ts';
import { privateGroupName, privateMediaGroup } from '../../signals/private-media.ts';
import { guestBrowsing } from '../../signals/user.ts';

/** Each visibility's word, colour, icon, and what it means. */
export const VISIBILITY = {
  public: { label: 'Public', color: 'green', Icon: IconWorld, explain: 'Anyone with its link, or any visitor, can see it without signing in' },
  restricted: { label: 'Restricted', color: 'orange', Icon: IconUsers, explain: 'Only some of the people with an account can see it' },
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

/** What a node shared with every account says. */
const EVERYONE = { label: 'All logged-in users', color: 'gray', Icon: IconUsers, explain: 'Every account can see it, and nobody who is not signed in' } as const;

/** How many names a chip says before it counts the rest. */
const NAMES_SHOWN = 2;

const LEVEL_WORD = { view: 'can view', edit: 'can edit' } as const;

/** Names of an audience, groups first. */
type Named = { name: string; kind: 'group' | 'person'; level: 'view' | 'edit' };

/**
 * An audience's groups and people by their names, as the signed-in account may list them. The
 * server names a group only to its members, so one it cannot name is counted in `hidden`.
 */
function namedAudience(audience: Audience, ids: ReturnType<typeof useIdentities>): { named: Named[]; hidden: number } {
  const groups = audience.groups.flatMap(({ gid, level }) => {
    const group = ids.groups.find((each) => each.gid === gid);
    return group && level !== 'none' ? [{ name: displayName(group), kind: 'group' as const, level }] : [];
  });
  const people = audience.people.flatMap(({ uid, level }) => {
    const user = ids.users.find((each) => each.uid === uid);
    return user && level !== 'none' ? [{ name: displayName(user), kind: 'person' as const, level }] : [];
  });
  return { named: [...groups, ...people], hidden: audience.groups.length - groups.length };
}

/**
 * Who can see a node, in a few words under its title: public, private, the groups and people it is
 * shared with, or every account; nothing when only its owner's own group does, as most things are.
 * Private media says the private group it is in, which marks it while that group is on. Clicking
 * opens the full list of who and what each may do, and from there the access dialog.
 * `compact` keeps a header's room: one name and a count.
 */
export function AccessChip({ path, ownership, compact = false }: { path: string; ownership: NodeOwnership; compact?: boolean }) {
  useSignals();
  const ids = useIdentities();
  const privateIn = privateMediaGroup(ownership);
  const visibility = ownershipVisibility(ownership, guestBrowsing.value);

  const primaryGidOf = (uid: number) => ids.users.find((user) => user.uid === uid)?.gid;
  const { named, hidden } = visibility === 'restricted' ? namedAudience(ownershipAudience(ownership, primaryGidOf), ids) : { named: [], hidden: 0 };

  let look: { label: string; color: string; Icon: typeof IconUsers; explain: string };
  if (privateIn) look = { label: `Private, in ${privateGroupName(privateIn)}`, ...PRIVATE_MEDIA, explain: privateMediaExplain(privateGroupName(privateIn)) };
  else if (visibility === null) look = EVERYONE;
  else if (visibility === 'restricted') {
    const label = audienceWords(named.map((each) => each.name), hidden, compact ? 1 : NAMES_SHOWN);
    if (!label) return null;
    look = { label, color: VISIBILITY.restricted.color, Icon: IconUsers, explain: VISIBILITY.restricted.explain };
  } else look = VISIBILITY[visibility];

  const badge = (
    <Badge
      component='button'
      type='button'
      variant='light'
      color={look.color}
      leftSection={<look.Icon size={12} />}
      style={{ cursor: 'pointer', textTransform: 'none' }}
    >
      {look.label}
    </Badge>
  );

  return (
    <Popover withArrow shadow='md' width={260} position='bottom-start'>
      <Popover.Target>
        <Tooltip label={look.explain} withArrow>{badge}</Tooltip>
      </Popover.Target>
      <Popover.Dropdown>
        <Stack gap={6}>
          <Text size='sm' fw={600}>{visibility === 'restricted' ? 'Shared with' : look.label}</Text>
          {visibility === 'restricted' || privateIn ? null : <Text size='xs' c='dimmed'>{look.explain}</Text>}
          {named.map((each) => (
            <Group key={`${each.kind}:${each.name}`} justify='space-between' wrap='nowrap' gap='xs'>
              <Text size='sm' truncate>{each.name}</Text>
              <Text size='xs' c='dimmed' style={{ whiteSpace: 'nowrap' }}>{LEVEL_WORD[each.level]}</Text>
            </Group>
          ))}
          {hidden > 0 && <Text size='xs' c='dimmed'>and {otherGroups(hidden)}</Text>}
          <Anchor component='button' type='button' size='xs' onClick={() => openAccessModal(path)} style={{ textAlign: 'left' }}>
            Open access settings
          </Anchor>
        </Stack>
      </Popover.Dropdown>
    </Popover>
  );
}
