import { Alert, Anchor, Badge, Box, Button, Divider, Group, Paper, Stack, Text, ThemeIcon } from '@mantine/core';
import { IconAlertTriangle, IconFolderSymlink, IconPlugConnected, IconPlugConnectedX, IconServer2 } from '@tabler/icons-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { MountEntry } from '@ein/api';
import { describeNodeError } from '../../../lib/access.ts';
import { shq } from '../../../lib/shquote.ts';
import { Note, PanelHeader, PanelSection, useInlineConfirm } from '../Accounts/PanelParts.tsx';
import { MountEditor } from './MountEditor.tsx';
import type { Mounts } from './useMounts.ts';

/** Whether it is a folder of another machine, which is set up here, rather than a part of EiN. */
export const isRemote = (mount: MountEntry): boolean => mount.type === 'sftp';

export function MountAvatar({ mount, size }: { mount: MountEntry; size: number }) {
  const Icon = isRemote(mount) ? IconServer2 : IconFolderSymlink;
  return (
    <ThemeIcon size={size} radius='md' variant='light' color={isRemote(mount) ? 'teal' : 'gray'}>
      <Icon size={Math.round(size * 0.56)} />
    </ThemeIcon>
  );
}

/** What is wrong with a mount, or that it answers; nothing while that is not known. */
export function MountState({ mount, problems }: { mount: MountEntry; problems?: Mounts['problems'] }) {
  if (mount.mounted === undefined) return <Badge size='sm' variant='dot' color='yellow' tt='none'>Not mounted</Badge>;
  if (!isRemote(mount) || !problems) return null;
  return problems.has(mount.path)
    ? <Badge size='sm' variant='dot' color='red' tt='none'>No answer</Badge>
    : <Badge size='sm' variant='dot' color='teal' tt='none'>Connected</Badge>;
}

type MountPanelProps = {
  mount: MountEntry;
  problems?: Mounts['problems'];
  /** The keys the saved mounts use. */
  usedKeys: string[];
  run: Mounts['run'];
  onRemoved: () => void;
};

/** One mount: where it comes from and whether it answers; one of another machine is changed and removed here. */
export function MountPanel({ mount, problems, usedKeys, run, onRemoved }: MountPanelProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const problem = problems?.get(mount.path);

  const connect = async () => {
    setBusy(true);
    setError(null);
    try {
      await run('mount -a');
    } catch (err) {
      setError(describeNodeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Stack gap='lg'>
      <PanelHeader
        avatar={<MountAvatar mount={mount} size={64} />}
        title={mount.path}
        meta={mount.source ?? mount.type}
        badges={
          <>
            <MountState mount={mount} problems={problems} />
            {!mount.rw && <Badge size='sm' variant='default' tt='none'>Read-only</Badge>}
          </>
        }
      />
      {mount.mounted === undefined
        ? (
          <Alert color='yellow' icon={<IconAlertTriangle size={16} />}>
            <Stack gap='sm' align='flex-start'>
              It is saved, but not mounted now.
              <Button size='xs' leftSection={<IconPlugConnected size={14} />} loading={busy} onClick={connect}>Mount it</Button>
            </Stack>
          </Alert>
        )
        : <Anchor component={Link} to={`/system/nodes?path=${encodeURIComponent(mount.path)}`} size='sm'>Open the folder</Anchor>}
      {problem && <Alert color='red' icon={<IconAlertTriangle size={16} />} title='The server does not answer'>{problem}</Alert>}
      {error && <Alert color='red' icon={<IconAlertTriangle size={16} />}>{error}</Alert>}
      {!isRemote(mount) ? <Note>A part of EiN itself. It is set up when EiN starts and cannot be changed here.</Note> : (
        <>
          <Divider />
          {mount.saved
            ? (
              <PanelSection title='Settings' lead='A change is saved once EiN has connected with it. Whatever is being read from the mount at that moment is cut off.'>
                <MountEditor key={mount.path} mount={{ path: mount.path, saved: mount.saved }} taken={[]} usedKeys={usedKeys} run={run} onSaved={() => {}} />
              </PanelSection>
            )
            : <Note warn>It was mounted in a terminal without --save, so it is gone when EiN starts again. Mount it with --save to change it here.</Note>}
          <Divider />
          <RemoveSection mount={mount} run={run} onRemoved={onRemoved} />
        </>
      )}
    </Stack>
  );
}

function RemoveSection({ mount, run, onRemoved }: Pick<MountPanelProps, 'mount' | 'run' | 'onRemoved'>) {
  const confirm = useInlineConfirm();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await run(`unmount --save ${shq(mount.path)}`);
      onRemoved();
    } catch (err) {
      setError(describeNodeError(err));
      setBusy(false);
    }
  };

  return (
    <PanelSection title='Remove' lead='Takes it out of EiN. The files stay on the server.' error={error} onDismiss={() => setError(null)}>
      {confirm.open
        ? (
          <Paper withBorder p='md' radius='md' role='group' aria-label='Remove the mount'>
            <Stack gap='sm'>
              <Text size='sm'>What uses {mount.path} in EiN no longer finds its files. Nothing is deleted on the server.</Text>
              <Group gap='xs'>
                <Button color='red' leftSection={<IconPlugConnectedX size={16} />} loading={busy} onClick={remove}>Remove {mount.path}</Button>
                <Button variant='default' disabled={busy} onClick={confirm.cancel}>Cancel</Button>
              </Group>
            </Stack>
          </Paper>
        )
        : (
          <Box>
            <Button ref={confirm.opener} variant='outline' color='red' leftSection={<IconPlugConnectedX size={16} />} onClick={confirm.show}>Remove…</Button>
          </Box>
        )}
    </PanelSection>
  );
}
