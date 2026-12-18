import { Anchor, Avatar, Badge, Box, Button, Code, Divider, Group, Menu, Stack, Switch, Text, Textarea, TextInput } from '@mantine/core';
import { IconCheck, IconChevronDown, IconDeviceFloppy, IconTrash, IconUser } from '@tabler/icons-react';
import { type FormEvent, Fragment, type ReactNode, useEffect, useState } from 'react';
import type { GroupDeleted, GroupEntry, GroupHome, GroupRole, GroupUpdated, MembershipChanged, MembershipRole, UserEntry } from '@ein/api';
import { groupHomePath } from '@ein/paths';
import { accountOption, displayName, isPersonalGroup, membershipOf } from '../../../lib/accounts.ts';
import { describeNodeError } from '../../../lib/access.ts';
import { countOf } from '../../../lib/count-of.ts';
import { shq } from '../../../lib/shquote.ts';
import { notify } from '../../../signals/notify.ts';
import { AccountAvatar } from './AccountAvatar.tsx';
import { GroupAvatar } from '../../Identity/GroupAvatar.tsx';
import { Checklist, type ChecklistItem } from './Checklist.tsx';
import { DeleteConfirm, Done, Note, PanelHeader, PanelSection, useInlineConfirm } from './PanelParts.tsx';
import { RenameSection } from './RenameSection.tsx';
import { OffAtSignIn } from './GroupList.tsx';
import type { Accounts } from './useAccounts.ts';

type GroupPanelProps = {
  group: GroupEntry;
  users: UserEntry[];
  groups: GroupEntry[];
  run: Accounts['run'];
  /**
   * Whether the reader is the administrator, who changes all of it; anyone else is one of the
   * group's admins, shown its members alone (`mayManage` says whether they change them).
   */
  administrator: boolean;
  /** After the group is deleted. */
  onDeleted: () => void;
  /** After the group has a new name. */
  onRenamed: (groupname: string) => void;
  /** Opens an account's own page; absent where the reader has none to open. */
  onOpenUser?: (username: string) => void;
};

/** What a group made at boot is for, said where it is edited. */
const ROLE_TEXT: Record<GroupRole, (name: string) => string> = {
  administrators: (name) =>
    `The administrator's own group, as root's is on Linux. Being in ${name} does not make anyone an administrator, and gives no write to the system's own folders and settings.`,
  everyone: (name) =>
    `Every account that signs in belongs to ${name}, but those taken out of it, such as an account for a screen. Sharing with ${name} shares with all of them.`,
  ssh: () => 'Its members may use ssh, scp and ssh-copy-id to reach other machines.',
  sudo: () =>
    'Its members may become the administrator for one sign-in by choosing Administer in the account menu and entering their password again. Taking someone out of the group ends that at once.',
  guests: () => "The guest account's own group. Visitors browse as the guest, so what this group may see, they may see.",
};

/** Everyone who belongs to `group`, linked, by primary group or by signing in. */
const memberCount = (group: GroupEntry, users: UserEntry[]): number => users.filter((user) => membershipOf(user, group) !== 'none').length;

/** `Anna Andersson, Bo Berg and Cecilia`, of names or of links. */
const listOf = (items: ReactNode[]): ReactNode =>
  items.map((item, index) => (
    <Fragment key={index}>
      {index > 0 && (index === items.length - 1 ? ' and ' : ', ')}
      {item}
    </Fragment>
  ));

/**
 * One group, edited in place: its title and description, its name, who is in it and who of them are
 * its admins, its shared home, and deleting it. Built-in groups say what they are for and cannot be
 * renamed or deleted, and an account's own group is renamed with it; `everyone` lists every
 * account ticked, and unticking one takes it out. Only `everyone` of the built-in
 * groups, and no account's own group, may have a home. A group's admin who is no administrator sees
 * who is in it, and changes that where the group's admins may.
 */
export function GroupPanel({ group, users, groups, run, administrator, onDeleted, onRenamed, onOpenUser }: GroupPanelProps) {
  const name = group.groupname;
  const owner = isPersonalGroup(group, users) ? users.find((user) => user.username === name) : undefined;

  if (!administrator) {
    return (
      <Stack gap='lg'>
        <PanelHeader
          avatar={<GroupAvatar role={group.role} size={64} />}
          title={displayName(group)}
          meta={name}
          badges={
            <>
              <Badge size='sm' variant='light' tt='none'>You are its admin</Badge>
              {group.private && <OffAtSignIn />}
              <Badge size='sm' variant='default' tt='none'>{countOf(memberCount(group, users), 'member', 'members')}</Badge>
            </>
          }
        />
        {group.description && <Note>{group.description}</Note>}
        <Divider />
        <MembersSection group={group} users={users} run={run} administrator={false} />
      </Stack>
    );
  }

  return (
    <Stack gap='lg'>
      <PanelHeader
        avatar={<GroupAvatar role={group.role} size={64} />}
        title={displayName(group)}
        meta={`${name}, gid ${group.gid}`}
        badges={
          <>
            {group.role && <Badge size='sm' variant='outline' color='gray' tt='none'>Built in</Badge>}
            {owner && <Badge size='sm' variant='light' color='gray' tt='none'>{owner.username}'s own group</Badge>}
            {group.private && <OffAtSignIn />}
            <Badge size='sm' variant='default' tt='none'>{countOf(memberCount(group, users), 'member', 'members')}</Badge>
          </>
        }
      />
      {group.role && <Note>{ROLE_TEXT[group.role](name)}</Note>}
      <Divider />
      <ProfileSection group={group} run={run} />
      <Divider />
      {!group.role && !owner && (
        <>
          <RenameSection
            kind='group'
            name={name}
            lead='What commands and settings call it, and the name of its shared home. What is shared with the group stays shared with it.'
            users={users}
            groups={groups}
            run={run}
            onRenamed={onRenamed}
          />
          <Divider />
        </>
      )}
      <MembersSection group={group} users={users} run={run} administrator onOpenUser={onOpenUser} />
      <Divider />
      {!group.role && !owner && (
        <>
          <PrivateSection group={group} run={run} />
          <Divider />
        </>
      )}
      {(!group.role || group.role === 'everyone') && !owner && (
        <>
          <HomeSection group={group} run={run} />
          <Divider />
        </>
      )}
      <DeleteSection group={group} users={users} groups={groups} run={run} onDeleted={onDeleted} />
    </Stack>
  );
}

type SectionProps = { group: GroupEntry; run: Accounts['run'] };

function ProfileSection({ group, run }: SectionProps) {
  const [title, setTitle] = useState(group.title ?? '');
  const [description, setDescription] = useState(group.description ?? '');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Each field follows its saved value when that changes, here or in a terminal.
  useEffect(() => setTitle(group.title ?? ''), [group.title]);
  useEffect(() => setDescription(group.description ?? ''), [group.description]);

  const dirty = title.trim() !== (group.title ?? '') || description.trim() !== (group.description ?? '');

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await run<GroupUpdated>(`group-update ${shq(group.groupname)} --title=${shq(title.trim())} --description=${shq(description.trim())}`);
      setSaved(true);
    } catch (err) {
      setError(describeNodeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <PanelSection title='Profile' lead='How the group is named where things are shared with it.' error={error} onDismiss={() => setError(null)}>
      <Stack component='form' gap='sm' maw={520} onSubmit={save}>
        <TextInput
          label='Title'
          placeholder={group.groupname}
          value={title}
          disabled={busy}
          onChange={(event) => {
            setTitle(event.currentTarget.value);
            setSaved(false);
          }}
        />
        <Textarea
          label='Description'
          autosize
          minRows={2}
          value={description}
          disabled={busy}
          onChange={(event) => {
            setDescription(event.currentTarget.value);
            setSaved(false);
          }}
        />
        <Group gap='sm'>
          <Button type='submit' leftSection={<IconDeviceFloppy size={16} />} loading={busy} disabled={!dirty}>Save profile</Button>
          {saved && !dirty && <Done>Saved</Done>}
        </Group>
      </Stack>
    </PanelSection>
  );
}

/** Whether anyone may be an admin of the group: nobody is of the administrators' group or the guest's. */
const hasAdmins = (group: GroupEntry): boolean => group.role !== 'administrators' && group.role !== 'guests';

/** What being an admin of `group` adds, said where the role is chosen. */
const adminText = (group: GroupEntry): string =>
  group.role === 'everyone'
    ? 'Also edits everything shared with everyone to view'
    : group.role
    ? 'Also edits what is shared with the group to view'
    : 'Also edits what is shared with the group to view, and changes who is in it';

/** A member's role, and the menu that changes it where the reader may. */
function RoleControl({ group, role, editable, label, onRole }: {
  group: GroupEntry;
  role: MembershipRole;
  editable: boolean;
  /** Whose role it is, for a screen reader. */
  label: string;
  onRole: (role: MembershipRole) => void;
}) {
  const text = role === 'admin' ? 'Admin' : 'Member';
  if (!editable) return role === 'admin' ? <Badge size='sm' variant='light' color='gray' tt='none'>Admin</Badge> : null;
  return (
    <Menu position='bottom-end' shadow='md' width={260} withinPortal>
      <Menu.Target>
        <Button variant='subtle' color='gray' size='compact-xs' rightSection={<IconChevronDown size={12} />} aria-label={`${label}: ${text}`}>
          {text}
        </Button>
      </Menu.Target>
      <Menu.Dropdown>
        <Menu.Item onClick={() => onRole('member')} rightSection={role === 'member' ? <IconCheck size={16} /> : null}>
          <Text size='sm'>Member</Text>
          <Text size='xs' c='dimmed'>Sees everything shared with the group, and edits what it may edit</Text>
        </Menu.Item>
        <Menu.Item onClick={() => onRole('admin')} rightSection={role === 'admin' ? <IconCheck size={16} /> : null}>
          <Text size='sm'>Admin</Text>
          <Text size='xs' c='dimmed'>{adminText(group)}</Text>
        </Menu.Item>
      </Menu.Dropdown>
    </Menu>
  );
}

function MembersSection({ group, users, run, administrator, onOpenUser }: SectionProps & {
  users: UserEntry[];
  administrator: boolean;
  onOpenUser?: (username: string) => void;
}) {
  // The accounts whose membership is changing, each with the state it is changing to; and those whose role is.
  const [pending, setPending] = useState<Record<string, boolean>>({});
  const [roles, setRoles] = useState<Record<string, MembershipRole>>({});
  const [error, setError] = useState<string | null>(null);

  const mayManage = administrator || group.mayManage === true;
  const admins = group.admins ?? [];
  // A group's admin never takes the role from its last admin, by leaving or by being made a member.
  const isLastAdmin = (username: string): boolean => !administrator && admins.length === 1 && admins[0] === username;
  const byName = new Map(users.map((user) => [user.username, user]));
  const primaryOf = users.filter((user) => membershipOf(user, group) === 'primary');
  // The guest only while it is linked here, to be taken out; its groups give it nothing.
  const people = users.filter((user) => user.role !== 'guest' || membershipOf(user, group) !== 'none');
  // A link left to an account that no longer exists, listed by its name to be taken out.
  const gone = (group.members ?? []).filter((username) => !byName.has(username));

  const items: ChecklistItem[] = [
    ...people.map((user): ChecklistItem => {
      const kind = membershipOf(user, group);
      const target = pending[user.username];
      const title = displayName(user);
      const last = isLastAdmin(user.username);
      // The role is a second link beside the membership's, so only a linked member has one.
      const linked = target === undefined && group.members?.includes(user.username) === true;
      const role = roles[user.username] ?? (admins.includes(user.username) ? 'admin' : 'member');
      return {
        value: user.username,
        label: title,
        description: title === user.username ? undefined : user.username,
        avatar: <AccountAvatar user={user} size={24} />,
        checked: target ?? kind !== 'none',
        disabled: kind === 'primary' || !mayManage || last,
        note: kind === 'primary' ? 'primary group' : last ? 'the last admin' : undefined,
        busy: target !== undefined || user.username in roles,
        aside: linked && hasAdmins(group)
          ? (
            <RoleControl
              group={group}
              role={role}
              editable={mayManage && !last && !(user.username in roles)}
              label={title}
              onRole={(next) => setRole(user.username, next)}
            />
          )
          : undefined,
      };
    }),
    ...gone.map((username): ChecklistItem => ({
      value: username,
      label: username,
      avatar: (
        <Avatar size={24} radius='md'>
          <IconUser size={14} />
        </Avatar>
      ),
      checked: pending[username] ?? true,
      disabled: !mayManage,
      note: 'no longer an account',
      busy: username in pending,
    })),
  ];

  const apply = async (username: string, join: boolean) => {
    setError(null);
    setPending((current) => ({ ...current, [username]: join }));
    try {
      await run<MembershipChanged>(`group-${join ? 'add' : 'remove'}-member ${shq(group.groupname)} ${shq(username)}`);
    } catch (err) {
      setError(describeNodeError(err));
    } finally {
      setPending(({ [username]: _done, ...rest }) => rest);
    }
  };

  const setRole = async (username: string, role: MembershipRole) => {
    if ((admins.includes(username) ? 'admin' : 'member') === role) return;
    setError(null);
    setRoles((current) => ({ ...current, [username]: role }));
    try {
      await run<MembershipChanged>(`group-set-role ${shq(group.groupname)} ${shq(username)} ${role}`);
    } catch (err) {
      setError(describeNodeError(err));
    } finally {
      setRoles(({ [username]: _done, ...rest }) => rest);
    }
  };

  const lead = group.role === 'everyone'
    ? 'Every account is in it without being added. Untick one to keep it out of what is shared with everyone; changes apply the next time it signs in or opens its link.'
    : `Whoever is ticked sees everything shared with the group${
      hasAdmins(group) ? ', and an admin also edits what is shared with it to view' : ''
    }. Changes apply the next time each person signs in.`;

  return (
    <PanelSection title='Members' lead={lead} error={error} onDismiss={() => setError(null)}>
      <Checklist items={items} onToggle={apply} label={`Members of ${group.groupname}`} what='people' resetKey={group.groupname} />

      {!mayManage && <Note>Who is in {displayName(group)} is the administrator's to change.</Note>}

      {mayManage && primaryOf.length > 0 && (
        <Note>
          Primary members leave only when their primary group is changed{onOpenUser ? ', on their own page' : ', by the administrator'}: {listOf(primaryOf.map((user) =>
            onOpenUser
              ? (
                <Anchor
                  key={user.username}
                  component='button'
                  type='button'
                  size='sm'
                  onClick={() => onOpenUser(user.username)}
                >
                  {displayName(user)}
                </Anchor>
              )
              : displayName(user)
          ))}.{hasAdmins(group) && " They can't be its admins."}
        </Note>
      )}
    </PanelSection>
  );
}

/**
 * Whether the group is private: off in its members' sign-ins until each turns it on with their
 * password, from the account menu, and what is private media in it shows only then.
 */
function PrivateSection({ group, run }: SectionProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const on = group.private === true;

  const toggle = async (next: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await run<GroupUpdated>(`group-update ${shq(group.groupname)} ${next ? '--private' : '--no-private'}`);
    } catch (err) {
      setError(describeNodeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <PanelSection
      title='Private'
      lead='A private group is off when its members sign in. Each turns it on with their password from the account menu, and only then sees what is private in it.'
      error={error}
      onDismiss={() => setError(null)}
    >
      <Switch
        checked={on}
        disabled={busy}
        onChange={(event) => toggle(event.currentTarget.checked)}
        label={on ? 'Off at sign-in' : 'On whenever its members sign in'}
        description={on ? 'Making it ordinary shows what it holds in every sign-in of its members at once.' : undefined}
      />
    </PanelSection>
  );
}

function HomeSection({ group, run }: SectionProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const home = group.home ?? false;

  const toggle = async (on: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await run<GroupHome>(`group-home ${shq(group.groupname)}${on ? '' : ' --off'}`);
    } catch (err) {
      setError(describeNodeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <PanelSection
      title='Shared home'
      lead='A folder the members share and nobody else sees, where modules keep what the group has in common.'
      error={error}
      onDismiss={() => setError(null)}
    >
      <Switch
        checked={home}
        disabled={busy}
        onChange={(event) => toggle(event.currentTarget.checked)}
        label={home
          ? (
            <>
              At <Code>{groupHomePath(group.groupname)}</Code>
            </>
          )
          : 'No shared home'}
        description={home ? 'Turning it off moves the folder to your trash.' : undefined}
      />
    </PanelSection>
  );
}

function DeleteSection({ group, users, groups, run, onDeleted }: SectionProps & { users: UserEntry[]; groups: GroupEntry[]; onDeleted: () => void }) {
  const confirm = useInlineConfirm();
  const [busy, setBusy] = useState(false);
  const administrators = groups.find((each) => each.role === 'administrators')?.groupname ?? 'admin';
  const [heir, setHeir] = useState<string | null>(administrators);
  const [error, setError] = useState<string | null>(null);

  if (group.role) return <PanelSection title='Delete' lead="Built-in groups can't be deleted." />;

  const heirs = groups.filter((each) => each.groupname !== group.groupname).map(accountOption);
  const primaryOf = users.filter((user) => user.gid === group.gid);

  const remove = async () => {
    if (!heir) return;
    setBusy(true);
    setError(null);
    try {
      const deleted = await run<GroupDeleted>(
        `group-delete ${shq(group.groupname)} --to=${shq(heir)}${primaryOf.length > 0 ? ' --force' : ''}${group.home ? ' --remove-home' : ''}`,
      );
      notify({ message: `Deleted ${deleted.deleted}. ${countOf(deleted.owned, 'item', 'items')} passed to ${deleted.to}.`, color: 'green' });
      onDeleted();
    } catch (err) {
      setError(describeNodeError(err));
      setBusy(false);
    }
  };

  return (
    <PanelSection title='Delete' lead='Removes the group; nobody loses their account.' error={error} onDismiss={() => setError(null)}>
      {confirm.open
        ? (
          <DeleteConfirm
            heirs={heirs}
            heir={heir}
            onHeir={setHeir}
            action={`Delete ${group.groupname}`}
            busy={busy}
            onConfirm={remove}
            onCancel={confirm.cancel}
          >
            Deleting {group.groupname} removes the group.{' '}
            {primaryOf.length > 0 && <>It is the primary group of {listOf(primaryOf.map(displayName))}; they go back to their own groups.{' '}</>}
            {group.home && <>Its shared home goes to your trash.{' '}</>}
            What it owns passes to the group:
          </DeleteConfirm>
        )
        : (
          <Box>
            <Button ref={confirm.opener} variant='outline' color='red' leftSection={<IconTrash size={16} />} onClick={confirm.show}>Delete group…</Button>
          </Box>
        )}
    </PanelSection>
  );
}
