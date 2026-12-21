import { Alert, Button, Stack, Text } from '@mantine/core';
import { useSignals } from '@preact/signals-react/runtime';
import { IconAlertCircle } from '@tabler/icons-react';
import { useEffect, useState } from 'react';
import type { AccessSetResult } from '@ein/api';
import { countOf } from '../../lib/count-of.ts';
import { buildMakePrivateCommand } from '../../lib/share.ts';
import { notify } from '../../signals/notify.ts';
import { type MakePrivateRequest, makePrivateRequest } from '../../signals/private-media.ts';
import { noteSharingChanged } from '../../signals/share.ts';
import { execCommand } from '../../signals/shell-client.ts';
import { Dialog, DialogActions } from '../Surface/Dialog.tsx';

/**
 * The one make-private dialog, mounted at the app root, for what `openMakePrivate` asks: it says
 * that what is made private is its owner's alone. It is changed with `access-set --mode 0700 -b
 * --drop-links --pin` (`buildMakePrivateCommand`), so no link opens it and a change to the sharing
 * of what holds it does not reach it; a folder or an album alone. Hiding is apart from it.
 */
export function MakePrivateHost() {
  useSignals();
  const request = makePrivateRequest.value;
  // The request outlives its signal while the dialog fades out.
  const [shown, setShown] = useState<MakePrivateRequest | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  useEffect(() => {
    if (!request) return;
    setShown(request);
    setFailure(null);
  }, [request]);

  if (!shown) return null;

  const close = () => (makePrivateRequest.value = null);
  const one = shown.paths.length === 1;
  const it = one ? 'it' : 'them';

  const save = async () => {
    setBusy(true);
    setFailure(null);
    try {
      const result = await execCommand<AccessSetResult>(buildMakePrivateCommand(shown.paths, { container: shown.container }));
      noteSharingChanged(shown.paths[0], { inPlace: shown.inPlace });
      if (result.failed > 0) {
        setFailure(`${countOf(result.failed, 'item was', 'items were')} left as before: you cannot change them.`);
        return;
      }
      notify({ message: `${one ? 'Made' : `${countOf(shown.paths.length, 'item', 'items')} made`} private` });
      shown.onDone?.(true);
      close();
    } catch (err) {
      noteSharingChanged(shown.paths[0], { inPlace: shown.inPlace });
      setFailure(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog opened={request !== null} onClose={close} title={`Make ${shown.noun} private`} icon='lock' pattern='media' size='md' floating>
      <Stack gap='md'>
        <Text size='sm'>
          Only you see {it}. No link opens {it}, and changes to how {shown.container ? 'what holds it' : 'its album'} is shared do not reach {it}.
          {shown.container && ' Nobody else gets to what it holds either.'}
        </Text>
        {failure && (
          <Alert color='yellow' icon={<IconAlertCircle size={16} />}>
            {failure}
          </Alert>
        )}
      </Stack>
      <DialogActions>
        <Button variant='default' onClick={close}>Cancel</Button>
        <Button loading={busy} onClick={() => void save()}>Make private</Button>
      </DialogActions>
    </Dialog>
  );
}
