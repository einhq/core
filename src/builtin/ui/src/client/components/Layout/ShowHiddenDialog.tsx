import { Alert, Button, PasswordInput, Text } from '@mantine/core';
import { IconAlertCircle } from '@tabler/icons-react';
import { useState } from 'react';
import { showHidden } from '../../signals/user.ts';
import { Dialog, DialogActions } from '../Surface/Dialog.tsx';

/** `hidden`'s refusal in words, without the command's name in front. */
const problem = (error: unknown): string => {
  const message = (error instanceof Error ? error.message : String(error)).replace(/^hidden:\s*/, '').trim();
  return message === 'authentication failed' ? 'That is not your password.' : message;
};

/**
 * Asks for the password again and shows hidden things in this session's sign-in (`hidden on`), then
 * loads the page again, so they are read and shown.
 */
export function ShowHiddenDialog({ opened, onClose }: { opened: boolean; onClose: () => void }) {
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
      await showHidden(password);
      globalThis.location.reload();
    } catch (err) {
      setError(problem(err));
      setBusy(false);
    }
  };

  return (
    <Dialog opened={opened} onClose={close} title='Show hidden' icon='eye' pattern='system' size='sm' floating onSubmit={() => void submit()}>
      <Text size='sm' mb='md'>
        Enter your password again to see what is hidden, in every tab of this sign-in, until you hide it again or sign out.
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
