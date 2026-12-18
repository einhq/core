import { Alert, Button, PasswordInput, Select, Text } from '@mantine/core';
import { IconAlertCircle } from '@tabler/icons-react';
import { useState } from 'react';
import type { GroupEntry, ShownAsGroup } from '@ein/api';
import { showAsGroup, stopShowingAs } from '../../signals/user.ts';
import { Dialog, DialogActions } from '../Surface/Dialog.tsx';

/** `show-as`'s refusal in words, without the command's name in front. */
const problem = (error: unknown): string => {
  const message = (error instanceof Error ? error.message : String(error)).replace(/^show-as:\s*/, '').trim();
  return message === 'authentication failed' ? 'That is not your password.' : message;
};

/** A group as the account menu and its dialogs name it. */
export const groupName = (group: Pick<GroupEntry, 'groupname' | 'title'>): string => group.title || group.groupname;

/**
 * Makes this session's sign-in show things as one of `groups` (`show-as --session`), the one given
 * first chosen, then loads the page again: every page and terminal of it shows only what that group
 * may see, for a slideshow on this screen with others looking on.
 */
export function ShowAsDialog({ groups, opened, onClose }: { groups: GroupEntry[]; opened: boolean; onClose: () => void }) {
  const [chosen, setChosen] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const groupname = chosen ?? groups[0]?.groupname ?? null;

  const close = () => {
    setChosen(null);
    setError('');
    onClose();
  };

  const submit = async () => {
    if (!groupname || busy) return;
    setBusy(true);
    setError('');
    try {
      await showAsGroup(groupname);
      globalThis.location.reload();
    } catch (err) {
      setError(problem(err));
      setBusy(false);
    }
  };

  return (
    <Dialog opened={opened} onClose={close} title='Show as a group' icon='eye' pattern='system' size='sm' floating onSubmit={() => void submit()}>
      <Text size='sm' mb='md'>
        Every tab of this sign-in shows only what the group may see, and changes nothing, until you stop it with your password.
      </Text>
      {error && (
        <Alert icon={<IconAlertCircle size={16} />} color='red' variant='light' mb='md'>
          {error}
        </Alert>
      )}
      {groups.length > 1 && (
        <Select
          data-autofocus
          label='Group'
          data={groups.map((group) => ({ value: group.groupname, label: groupName(group) }))}
          value={groupname}
          onChange={setChosen}
          allowDeselect={false}
          comboboxProps={{ withinPortal: true }}
          disabled={busy}
        />
      )}
      <DialogActions>
        <Button variant='default' onClick={close}>Cancel</Button>
        <Button type='submit' loading={busy} disabled={!groupname}>
          {groups.length === 1 ? `Show as ${groupName(groups[0])}` : 'Show as'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

/**
 * Asks for the password again and makes this session's sign-in show all the account may see again,
 * after it showed things as `group`, then loads the page again.
 */
export function StopShowingAsDialog({ group, opened, onClose }: { group: ShownAsGroup; opened: boolean; onClose: () => void }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const close = () => {
    setPassword('');
    setError('');
    onClose();
  };

  const submit = async () => {
    if (password === '' || busy) return;
    setBusy(true);
    setError('');
    try {
      await stopShowingAs(password);
      globalThis.location.reload();
    } catch (err) {
      setError(problem(err));
      setBusy(false);
    }
  };

  const name = groupName(group);
  return (
    <Dialog opened={opened} onClose={close} title={`Stop showing as ${name}`} icon='eye' pattern='system' size='sm' floating onSubmit={() => void submit()}>
      <Text size='sm' mb='md'>
        Enter your password to see everything you may see again, in every tab of this sign-in.
      </Text>
      {error && (
        <Alert icon={<IconAlertCircle size={16} />} color='red' variant='light' mb='md'>
          {error}
        </Alert>
      )}
      <PasswordInput data-autofocus label='Password' value={password} onChange={(event) => setPassword(event.currentTarget.value)} disabled={busy} />
      <DialogActions>
        <Button variant='default' onClick={close}>Cancel</Button>
        <Button type='submit' loading={busy} disabled={password === ''}>Stop</Button>
      </DialogActions>
    </Dialog>
  );
}
