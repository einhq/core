import { Alert, Button, Container, Stack, Title } from '@mantine/core';
import { IconAlertCircle } from '@tabler/icons-react';
import { type ReactNode, useState } from 'react';
import { useMatches } from 'react-router-dom';
import { useSurface } from '../../hooks/useSurface.ts';
import { DetailsAndAccess } from '../Access/DetailsAndAccess.tsx';
import { DialogActions } from '../Surface/Dialog.tsx';

export type RouteFormProps = {
  /** Does what the form is for; what it throws is shown over the buttons. */
  submit: () => Promise<void>;
  /** Not to be submitted yet. */
  disabled?: boolean;
  submitLabel?: string;
  /** Who has access to it, on a tab of its own (`DetailsAndAccess`). */
  access?: ReactNode;
  children: ReactNode;
};

/**
 * A route's form: its fields, why it failed when it did, and Cancel and submit, which Enter in a
 * field presses too. Shown wherever the route is — in the shell's dialog, which takes its title from
 * the route's `handle` and holds the tabs in its header and the buttons in its bar, or as a page,
 * where the same title heads it.
 */
export function RouteForm({ submit, disabled = false, submitLabel = 'Create', access, children }: RouteFormProps) {
  const surface = useSurface();
  const title = useMatches().map((match) => (match.handle as { title?: string } | undefined)?.title).filter(Boolean).at(-1);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    if (disabled || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await submit();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const form = (
    <form
      className='mrx-dialog-form'
      onSubmit={(event) => {
        event.preventDefault();
        void run();
      }}
    >
      <DetailsAndAccess access={access}>{children}</DetailsAndAccess>
      {error && <Alert color='red' icon={<IconAlertCircle size={16} />} variant='light'>{error}</Alert>}
      <DialogActions>
        <Button variant='default' onClick={surface.close} disabled={submitting}>Cancel</Button>
        <Button type='submit' loading={submitting} disabled={disabled}>{submitLabel}</Button>
      </DialogActions>
    </form>
  );

  if (surface.kind !== 'page') return form;
  return (
    <Container size='sm' py='xl'>
      {title && <Title order={2} mb='lg'>{title}</Title>}
      <Stack gap='lg'>{form}</Stack>
    </Container>
  );
}
