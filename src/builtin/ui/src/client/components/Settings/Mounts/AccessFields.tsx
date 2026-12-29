import { Alert, Fieldset, Radio, Stack, Switch, Text } from '@mantine/core';
import { IconAlertTriangle } from '@tabler/icons-react';
import { useMemo } from 'react';
import { useAccessIds } from '../../../hooks/useAccessIds.ts';
import { useNewAccess } from '../../../hooks/useNewAccess.ts';
import { describeNodeError } from '../../../lib/access.ts';
import { grantsOf, type MountForm, withGroup, withoutGroup } from '../../../lib/mounts.ts';
import { adminsWhoEdit, grantKey } from '../../../lib/share.ts';
import { GranteePicker, GrantRow } from '../../Access/GranteeList.tsx';
import { PageLoader } from '../../Layout/PageLoader.tsx';

type AccessFieldsProps = {
  form: MountForm;
  onChange: (part: Partial<MountForm>) => void;
  /** The account that owns what is in the mount, by uid: the administrator unless it was saved with another. */
  owner: number;
  disabled: boolean;
};

/**
 * Who may use the mount: whoever the server's permissions allow, or the groups chosen, as the access
 * dialog lists them. A group's members view it and its admins change it.
 */
export function AccessFields({ form, onChange, owner, disabled }: AccessFieldsProps) {
  return (
    <Fieldset legend='Access'>
      <Stack gap='md'>
        <Radio.Group label='Who may use it' value={form.byGroups ? 'groups' : 'server'} onChange={(value) => onChange({ byGroups: value === 'groups' })}>
          <Stack gap='xs' mt='xs'>
            <Radio
              value='server'
              label="Whoever the server's own permissions allow"
              description='What everyone may open or change on the server, everyone in EiN may too. The rest is for the administrator alone.'
              disabled={disabled}
            />
            <Radio
              value='groups'
              label='The groups you choose'
              description={`A group's members may view it${form.readonly ? '' : ', and its admins may change it'}, whatever the server's permissions are.`}
              disabled={disabled}
            />
          </Stack>
        </Radio.Group>
        {form.byGroups && <GroupList form={form} onChange={onChange} owner={owner} disabled={disabled} />}
        <Switch
          label='Read-only'
          description='Nothing on the server is changed from EiN, not by the administrator either.'
          checked={form.readonly}
          disabled={disabled}
          onChange={(event) => onChange({ readonly: event.currentTarget.checked })}
        />
      </Stack>
    </Fieldset>
  );
}

function GroupList({ form, onChange, owner, disabled }: AccessFieldsProps) {
  const isAdmin = useAccessIds()?.admin === true;
  // The groups there are, with their admins, as the access dialog has them for something new.
  const { info, error } = useNewAccess('directory', '/');
  const rows = useMemo(() => grantsOf(form, info?.groups ?? []), [form, info]);

  const options = useMemo(() => {
    const listed = new Set(rows.map(({ grant }) => grant.name));
    // Feature groups (`ssh`, `sudo`, a module's) come last: they are seldom an audience.
    return (info?.groups ?? [])
      .filter((group) => group.role !== 'guests' && !listed.has(group.groupname))
      .map((group) => ({
        value: `group:${group.gid}`,
        label: group.role === 'everyone' ? 'Everyone with an account' : group.title ?? group.groupname,
        rank: group.role === 'everyone' ? 0 : group.feature ? 2 : 1,
      }))
      .sort((a, b) => a.rank - b.rank || a.label.localeCompare(b.label))
      .filter((option, index, all) => all.findIndex(({ value }) => value === option.value) === index)
      .map(({ value, label }) => ({ value, label }));
  }, [info, rows]);

  if (error) return <Alert color='red' icon={<IconAlertTriangle size={16} />}>{describeNodeError(error)}</Alert>;
  if (!info) return <PageLoader />;

  const add = (value: string) => {
    const group = info.groups.find((each) => `group:${each.gid}` === value);
    if (group) onChange(withGroup(form, group.groupname));
  };
  const viewers = rows.filter((row) => row.from === 'read').map(({ grant }) => grant.title ?? grant.name);

  return (
    <Stack gap='xs' pl='lg'>
      <GranteePicker
        options={options}
        groups={info.groups}
        isListed={(group) => rows.some(({ grant }) => grant.name === group.groupname)}
        onAdd={add}
        label='Add groups'
        nothingFound='No group by that name'
        disabled={disabled}
      />
      <Stack gap='sm' mt={4}>
        {rows.map(({ grant, from }) => (
          <GrantRow
            key={grantKey(grant)}
            grant={grant}
            showMembers={isAdmin}
            // One let in to view only gives its admins nothing more, unless another account owns the mount.
            admins={form.readonly ? undefined : adminsWhoEdit(grant, info.groups, from === 'read' ? owner : undefined)}
            onRemove={() => onChange(withoutGroup(form, grant.name))}
            disabled={disabled}
          />
        ))}
        {viewers.length > 0 && owner === 0 && !form.readonly && (
          <Text size='xs' c='dimmed'>{viewers.join(', ')} may only view it, admins included. Remove and add the group again to let its admins change it.</Text>
        )}
        <Text size='xs' c='dimmed'>
          {rows.length === 0
            ? 'Only the administrator can use it.'
            : form.readonly
            ? 'The administrator can always view it.'
            : 'The administrator can always view and change it.'}
        </Text>
      </Stack>
    </Stack>
  );
}
