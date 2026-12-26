import { ActionIcon, Button, Group, Select, Stack, Switch, Text, ThemeIcon, Tooltip } from '@mantine/core';
import { IconLock, IconPlus, IconUserPlus, IconWorld, IconX } from '@tabler/icons-react';
import { useMemo } from 'react';
import type { AccessInfo } from '@ein/api';
import { useAccessIds } from '../../hooks/useAccessIds.ts';
import { adminsWhoEdit, grantKey, listedGrants, type ShareDraft, visitorsSee, withGrant, withoutGrant, withVisitors, yourGroups } from '../../lib/share.ts';
import { GrantIdentity, OwnerIdentity } from './AccessIdentity.tsx';

type PeopleEditorProps = {
  draft: ShareDraft;
  onChange: (draft: ShareDraft) => void;
  info: Pick<AccessInfo, 'groups' | 'users' | 'guestBrowsing'>;
  /** The node's owner; absent for several nodes, each with its own. */
  owner?: { uid: number; name: string; username?: string; path?: string; personPath?: string; you: boolean };
  /** How many nodes it edits, for the words that stand in for their owners. */
  count?: number;
  editable: boolean;
  /** An administrator may see who is in a group. */
  showMembers: boolean;
};

/**
 * Who may see and change a node: its owner, then everyone given access, which is to view it; a
 * group's admins edit it too (`adminsWhoEdit`). A grant that lets its whole group or its person edit,
 * as the default access or `access-set` gives, says so and is kept until it is removed. Someone new is added from the box at the top, or by a button for each group the reader is in. Visitors who are not signed in are one more
 * row, a grant to the guest's group, where they may browse or that grant is already there.
 */
export function PeopleEditor({ draft, onChange, info, owner, count = 1, editable, showMembers }: PeopleEditorProps) {
  const you = useAccessIds();
  const rows = listedGrants(draft);
  const suggested = yourGroups(info.groups, you).filter((group) => !rows.some((grant) => grant.kind === 'group' && grant.id === group.gid));

  // Everyone not listed, the group of everyone with an account first, then groups, then people.
  // Deduplicated by value: two group nodes can carry one gid, which is one grant to the access
  // model, and Mantine throws on a repeated value.
  const options = useMemo(() => {
    const listed = new Set(rows.map((grant) => `${grant.kind}:${grant.id}`));
    const seen = new Set<string>();
    // Feature groups (`ssh`, `sudo`, a module's) come after the people: nobody shares an album with them.
    const audiences = info.groups.filter((group) => group.role !== 'guests' && !group.feature);
    const features = info.groups.filter((group) => group.role !== 'guests' && group.feature);
    const labelled = (list: typeof audiences) =>
      list
        .map((group) => ({
          value: `group:${group.gid}`,
          label: group.role === 'everyone' ? 'Everyone with an account' : `${group.title ?? group.groupname} (group)`,
          first: group.role === 'everyone',
        }))
        .sort((a, b) => Number(b.first) - Number(a.first) || a.label.localeCompare(b.label));
    const users = info.users
      .filter((user) => user.uid !== owner?.uid)
      .map((user) => ({ value: `user:${user.uid}`, label: user.title ? `${user.title} (${user.username})` : user.username, first: false }))
      .sort((a, b) => a.label.localeCompare(b.label));
    const offered: { value: string; label: string }[] = [];
    for (const { value, label } of [...labelled(audiences), ...users, ...labelled(features)]) {
      if (listed.has(value) || seen.has(value)) continue;
      seen.add(value);
      offered.push({ value, label });
    }
    return offered;
  }, [info, rows, owner?.uid]);

  const add = (value: string | null) => {
    if (!value) return;
    const [kind, raw] = value.split(':');
    const id = Number(raw);
    if (kind === 'group') {
      const group = info.groups.find((candidate) => candidate.gid === id);
      if (group) onChange(withGrant(draft, { kind: 'group', id, name: group.groupname, title: group.title, members: group.members, role: group.role, level: 'view' }));
    } else {
      const user = info.users.find((candidate) => candidate.uid === id);
      if (user) {
        onChange(withGrant(draft, { kind: 'user', id, name: user.username, title: user.title, path: user.path, personPath: user.personPath, level: 'view' }));
      }
    }
  };

  const visitors = visitorsSee(draft);
  const guests = info.groups.find((group) => group.role === 'guests')?.groupname;

  return (
    <Stack gap='xs'>
      {editable && (
        <Select
          searchable
          value={null}
          onChange={add}
          data={options}
          placeholder='Add people or groups'
          nothingFoundMessage='Nobody by that name'
          leftSection={<IconUserPlus size={16} />}
          aria-label='Add people or groups'
        />
      )}

      {editable && suggested.length > 0 && (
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
                onClick={() => add(`group:${group.gid}`)}
              >
                {name}
              </Button>
            );
          })}
        </Group>
      )}

      <Stack gap='sm' mt={editable ? 4 : 0}>
        {owner
          ? (
            <Group gap='sm' wrap='nowrap'>
              <OwnerIdentity name={owner.name} username={owner.username} path={owner.personPath ?? owner.path} you={owner.you} />
              <Text size='sm' c='dimmed' style={{ flex: 'none' }}>Owner</Text>
            </Group>
          )
          : <Text size='sm' c='dimmed'>{count === 1 ? 'Its owner can always see and change it.' : 'Each keeps its owner, who can always see and change it.'}</Text>}

        {rows.map((grant) => (
          <Group key={grantKey(grant)} gap='sm' wrap='nowrap'>
            <GrantIdentity grant={grant} showMembers={showMembers} admins={adminsWhoEdit(grant, info.groups, owner?.uid)} />
            {editable && (
              <Tooltip label='Remove access' withArrow>
                <ActionIcon
                  variant='subtle'
                  color='gray'
                  onClick={() => onChange(withoutGrant(draft, grantKey(grant)))}
                  aria-label={`Remove access for ${grant.title ?? grant.name}`}
                  style={{ flex: 'none' }}
                >
                  <IconX size={16} />
                </ActionIcon>
              </Tooltip>
            )}
          </Group>
        ))}

        {(info.guestBrowsing || visitors) && (
          <Group gap='sm' wrap='nowrap'>
            <Group gap='sm' wrap='nowrap' style={{ flex: 1, minWidth: 0 }}>
              <ThemeIcon size={32} radius='xl' variant='light' color={visitors ? 'teal' : 'gray'} style={{ flex: 'none' }}>
                {visitors ? <IconWorld size={18} /> : <IconLock size={18} />}
              </ThemeIcon>
              <Stack gap={0} style={{ minWidth: 0 }}>
                <Text size='sm'>Visitors who are not signed in</Text>
                <Text size='xs' c='dimmed'>
                  {info.guestBrowsing ? 'Anyone who opens EiN, without an account' : 'This EiN asks visitors to sign in, so they see it only once it lets them browse'}
                </Text>
              </Stack>
            </Group>
            {editable
              ? (
                <Switch
                  size='sm'
                  labelPosition='left'
                  label='Can view'
                  aria-label='Visitors who are not signed in can view'
                  checked={visitors}
                  onChange={(event) => onChange(withVisitors(draft, event.currentTarget.checked, guests))}
                  style={{ flex: 'none' }}
                />
              )
              : <Text size='sm' c='dimmed' style={{ flex: 'none' }}>{visitors ? 'Can view' : 'No access'}</Text>}
          </Group>
        )}

        {rows.length === 0 && !visitors && <Text size='xs' c='dimmed'>Nobody else has access.</Text>}
      </Stack>
    </Stack>
  );
}
