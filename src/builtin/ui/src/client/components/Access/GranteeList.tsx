import { ActionIcon, Button, Group, Select, Tooltip } from '@mantine/core';
import { IconPlus, IconUserPlus, IconX } from '@tabler/icons-react';
import type { AccessGrant, AccessInfo } from '@ein/api';
import { useAccessIds } from '../../hooks/useAccessIds.ts';
import { type adminsWhoEdit, yourGroups } from '../../lib/share.ts';
import { GrantIdentity } from './AccessIdentity.tsx';

type GranteePickerProps = {
  /** What the box offers; the value is what `onAdd` is given. */
  options: { value: string; label: string }[];
  /** The groups there are, of which the reader's own are offered as buttons when `isListed` does not have them. */
  groups: AccessInfo['groups'];
  isListed: (group: AccessInfo['groups'][number]) => boolean;
  /** What to do with one chosen in the box, `group:<gid>` for one of the buttons. */
  onAdd: (value: string) => void;
  label: string;
  nothingFound: string;
  disabled?: boolean;
};

/** The box someone is given access from, and a button for each group the reader is in. */
export function GranteePicker({ options, groups, isListed, onAdd, label, nothingFound, disabled }: GranteePickerProps) {
  const suggested = yourGroups(groups, useAccessIds()).filter((group) => !isListed(group));
  return (
    <>
      <Select
        searchable
        value={null}
        onChange={(value) => value && onAdd(value)}
        data={options}
        placeholder={label}
        nothingFoundMessage={nothingFound}
        leftSection={<IconUserPlus size={16} />}
        aria-label={label}
        disabled={disabled}
      />
      {suggested.length > 0 && (
        <Group gap='xs' role='group' aria-label='Your groups'>
          {suggested.map((group) => {
            const name = group.title ?? group.groupname;
            return (
              <Button
                key={group.gid}
                variant='default'
                size='compact-sm'
                leftSection={<IconPlus size={14} />}
                aria-label={`Add ${name}`}
                disabled={disabled}
                onClick={() => onAdd(`group:${group.gid}`)}
              >
                {name}
              </Button>
            );
          })}
        </Group>
      )}
    </>
  );
}

type GrantRowProps = {
  grant: AccessGrant;
  /** An administrator may see who is in a group. */
  showMembers: boolean;
  admins?: ReturnType<typeof adminsWhoEdit>;
  /** Absent when it cannot be taken away. */
  onRemove?: () => void;
  disabled?: boolean;
};

/** Someone with access, who edits through it, and the button that takes it away. */
export function GrantRow({ grant, showMembers, admins, onRemove, disabled }: GrantRowProps) {
  return (
    <Group gap='sm' wrap='nowrap'>
      <GrantIdentity grant={grant} showMembers={showMembers} admins={admins} />
      {onRemove && (
        <Tooltip label='Remove access' withArrow>
          <ActionIcon
            variant='subtle'
            color='gray'
            onClick={onRemove}
            disabled={disabled}
            aria-label={`Remove access for ${grant.title ?? grant.name}`}
            style={{ flex: 'none' }}
          >
            <IconX size={16} />
          </ActionIcon>
        </Tooltip>
      )}
    </Group>
  );
}
