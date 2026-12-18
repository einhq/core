import { Alert, Button, PasswordInput, Text } from '@mantine/core';
import { IconAlertCircle } from '@tabler/icons-react';
import { useState } from 'react';
import type { PrivateGroupUse } from '@ein/api';
import { privateGroupOn } from '../../signals/user.ts';
import { privateGroupName } from '../../signals/private-media.ts';
import { Dialog, DialogActions } from '../Surface/Dialog.tsx';

/** `group-use`'s refusal in words, without the command's name in front. */
const problem = (error: unknown): string => {
  const message = (error instanceof Error ? error.message : String(error)).replace(/^group use:\s*/, '').trim();
  return message === 'authentication failed' ? 'That is not your password.' : message;
};

/**
 * Asks for the password again and turns the private group `group` on in this session's sign-in,
 * then loads the page again, so what the group holds is read and shown.
 */
export function PrivateGroupDialog({ group, onClose }: { group: PrivateGroupUse | null; onClose: () => void }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const close = () => {
    setPassword('');
    setError('');
    onClose();
  };

  const submit = async () => {
    if (!group || password === '' || busy) return;
    setBusy(true);
    setError('');
    try {
      await privateGroupOn(group.groupname, password);
      globalThis.location.reload();
    } catch (err) {
      setError(problem(err));
      setBusy(false);
    }
  };

  const name = group ? privateGroupName(group) : '';
  return (
    <Dialog opened={group !== null} onClose={close} title={`Show ${name}`} icon='eye' pattern='system' size='sm' floating onSubmit={() => void submit()}>
      <Text size='sm' mb='md'>
        Enter your password again to see what is private in {name}, in every tab of this sign-in, until you hide it again or sign out.
      </Text>
      {error && (
        <Alert icon={<IconAlertCircle size={16} />} color='red' variant='light' mb='md'>
          {error}
        </Alert>
      )}
      <PasswordInput data-autofocus label='Password' value={password} onChange={(event) => setPassword(event.currentTarget.value)} disabled={busy} />
      <DialogActions>
        <Button variant='default' onClick={close}>Cancel</Button>
        <Button type='submit' loading={busy} disabled={password === ''}>Show</Button>
      </DialogActions>
    </Dialog>
  );
}
