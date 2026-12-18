import { Alert, Button, Radio, Stack, Text } from '@mantine/core';
import { useSignals } from '@preact/signals-react/runtime';
import { IconAlertCircle } from '@tabler/icons-react';
import { useEffect, useState } from 'react';
import type { AccessSetResult } from '@ein/api';
import { countOf } from '../../lib/count-of.ts';
import { buildMakePrivateCommand } from '../../lib/share.ts';
import { closeLightboxWithoutReturn, currentMediaItem } from '../../signals/album.ts';
import { notify } from '../../signals/notify.ts';
import { type MakePrivateRequest, makePrivateRequest, privateGroupName } from '../../signals/private-media.ts';
import { noteSharingChanged } from '../../signals/share.ts';
import { execCommand } from '../../signals/shell-client.ts';
import { privateGroups } from '../../signals/user.ts';
import { Dialog, DialogActions } from '../Surface/Dialog.tsx';

/**
 * The one make-private dialog, mounted at the app root, for what `openMakePrivate` asks: it says
 * that what is made private shows only while its private group is on, and gone from the page now
 * when the group is off; someone in several private groups chooses which. It is changed with
 * `access-set --group <g> --mode 0070 -b --drop-links --pin`, so no link opens it and a change to the
 * sharing of what holds it does not reach it; a folder or an album alone, hiding what it holds.
 */
export function MakePrivateHost() {
  useSignals();
  const request = makePrivateRequest.value;
  // The request outlives its signal while the dialog fades out.
  const [shown, setShown] = useState<MakePrivateRequest | null>(null);
  const groups = privateGroups.value;
  const [groupname, setGroupname] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  useEffect(() => {
    if (!request) return;
    setShown(request);
    setGroupname(groups.length === 1 ? groups[0].groupname : null);
    setFailure(null);
  }, [request]);

  if (!shown) return null;

  const close = () => (makePrivateRequest.value = null);
  const group = groups.find((each) => each.groupname === groupname);
  const one = shown.paths.length === 1;
  const it = one ? 'it' : 'them';

  const save = async () => {
    if (!group) return;
    setBusy(true);
    setFailure(null);
    try {
      const result = await execCommand<AccessSetResult>(buildMakePrivateCommand(shown.paths, group.groupname, { recursive: !shown.container }));
      noteSharingChanged(shown.paths[0]);
      if (result.failed > 0) {
        setFailure(`${countOf(result.failed, 'item was', 'items were')} left as before: you cannot change them.`);
        return;
      }
      // With the group off the viewer cannot show it any longer.
      const viewed = currentMediaItem.peek()?.path;
      if (!group.on && viewed && shown.paths.some((path) => viewed === path || viewed.startsWith(`${path}/`))) closeLightboxWithoutReturn();
      notify({ message: `${one ? 'Made' : `${countOf(shown.paths.length, 'item', 'items')} made`} private in ${privateGroupName(group)}` });
      shown.onDone?.(group.on);
      close();
    } catch (err) {
      noteSharingChanged(shown.paths[0]);
      setFailure(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const name = group ? privateGroupName(group) : 'the private group';
  return (
    <Dialog opened={request !== null} onClose={close} title={`Make ${shown.noun} private`} icon='eye-off' pattern='media' size='md' floating>
      <Stack gap='md'>
        {groups.length > 1 && (
          <Radio.Group label='Private in' value={groupname} onChange={setGroupname}>
            <Stack gap='xs' mt={6}>
              {groups.map((each) => (
                <Radio
                  key={each.groupname}
                  value={each.groupname}
                  label={privateGroupName(each)}
                  description={each.title ? each.groupname : undefined}
                />
              ))}
            </Stack>
          </Radio.Group>
        )}
        <Text size='sm'>
          Only the people in {name} see {it}, each only while they have {name} turned on, you too. No link opens {it}, and changes to how{' '}
          {shown.container ? 'what holds it' : 'its album'} is shared do not reach {it}.
          {shown.container && ' Everything in it is hidden with it.'}
        </Text>
        {group && !group.on && (
          <Text size='sm' c='dimmed'>
            {one ? 'It' : 'They'} will be gone from here at once. To see {it} again, choose Show {name}… in your account menu and enter your password.
          </Text>
        )}
        {failure && (
          <Alert color='yellow' icon={<IconAlertCircle size={16} />}>
            {failure}
          </Alert>
        )}
      </Stack>
      <DialogActions>
        <Button variant='default' onClick={close}>Cancel</Button>
        <Button loading={busy} disabled={!group} onClick={() => void save()}>Make private</Button>
      </DialogActions>
    </Dialog>
  );
}
