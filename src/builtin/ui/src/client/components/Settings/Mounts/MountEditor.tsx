import { Alert, Button, Fieldset, Group, Stack, Text, TextInput } from '@mantine/core';
import { IconAlertTriangle, IconFolderOpen } from '@tabler/icons-react';
import { type FormEvent, useState } from 'react';
import type { SftpListing } from '@ein/api';
import { describeNodeError, isNotFound } from '../../../lib/access.ts';
import type { FolderListing } from '../../../lib/folder-tree.ts';
import { connectionOf, folderProblem, foldersCommand, formOf, isServer, type MountForm, NEW_MOUNT, optionsOf, trustedOf } from '../../../lib/mounts.ts';
import { baseName, normalizePath, parentPath } from '../../../lib/node-path.ts';
import { isContainer } from '../../../lib/node-sort.ts';
import { shq } from '../../../lib/shquote.ts';
import { listNodes } from '../../../signals/nodes.ts';
import { execCommand } from '../../../signals/shell-client.ts';
import { FolderDialog } from '../../Nodes/FolderDialog.tsx';
import { Done } from '../Accounts/PanelParts.tsx';
import { AccessFields } from './AccessFields.tsx';
import { ServerFields } from './ServerFields.tsx';
import type { Mounts } from './useMounts.ts';

type MountEditorProps = {
  /** The mount changed; absent for a new one. */
  mount?: { path: string; saved: Record<string, string> };
  /** The mount points there are. */
  taken: string[];
  /** The keys the saved mounts use. */
  usedKeys: string[];
  run: Mounts['run'];
  onSaved: (path: string) => void;
  onCancel?: () => void;
};

const orNothing = (err: unknown): [] => {
  if (isNotFound(err)) return [];
  throw err;
};

/** EiN's own folders, for the mount point. One that is not there is empty: mounting makes it. */
const listOwn = async (path: string): Promise<FolderListing> => ({
  path,
  folders: (await listNodes(path).catch(orNothing)).filter(isContainer).map(({ name, childCount }) => ({ name, opens: childCount > 0 })),
});

/**
 * The form for an SFTP mount, a new one or one that is there. The connection comes first: the rest
 * is chosen once it has worked, since the server's folders are then there to choose from. A mount
 * is saved once it has connected, so a mistake leaves what was there.
 */
export function MountEditor({ mount, taken, usedKeys, run, onSaved, onCancel }: MountEditorProps) {
  const start = mount ? formOf(mount.path, mount.saved) : NEW_MOUNT;
  const [form, setForm] = useState<MountForm>(start);
  const [server, setServer] = useState(mount && trustedOf(mount.saved));
  /** The connection that worked last (`connectionOf`), which a saved mount's is taken to do. */
  const [worked, setWorked] = useState(server && connectionOf(start));
  const [home, setHome] = useState('');
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [touched, setTouched] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [choosing, setChoosing] = useState<'path' | 'point' | null>(null);

  const change = (part: Partial<MountForm>) => {
    setForm((current) => ({ ...current, ...part }));
    setDone(false);
    setError(null);
  };
  const text = (key: 'point' | 'path') => ({
    value: form[key],
    disabled: off,
    autoComplete: 'off',
    style: { flex: 1, minWidth: 0 },
    onChange: (event: { currentTarget: { value: string } }) => change({ [key]: event.currentTarget.value }),
  });

  const trusted = isServer(form, server) ? server : undefined;
  const connected = trusted !== undefined && worked === connectionOf(form);
  const off = saving || testing || !connected;
  const problem = folderProblem(form, mount ? [] : taken);
  const options = trusted && optionsOf(form, trusted, mount?.saved);
  const saved = mount && trustedOf(mount.saved);
  const changed = !mount || !saved || options !== optionsOf(start, saved, mount.saved);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (off || problem || !options) return;
    const point = form.point.trim();
    setSaving(true);
    setError(null);
    try {
      await run(`mount --save${mount ? ' --replace' : ''} ${shq(point)} sftp ${shq(options)}`);
      setDone(true);
      onSaved(point);
    } catch (err) {
      setError(describeNodeError(err));
    } finally {
      setSaving(false);
    }
  };

  const listServer = async (path: string): Promise<FolderListing> => {
    const listing = await execCommand<SftpListing>(foldersCommand(form, trusted!, path));
    if (!listing) throw new Error('the server did not answer');
    return { path: listing.path, folders: listing.entries };
  };

  const point = form.point.trim();
  // `/mnt/` says where, and leaves the name to be given.
  const pointFolder = point.endsWith('/') ? normalizePath(point) : parentPath(normalizePath(point));
  const pointName = point.endsWith('/') ? baseName(form.path.trim()) : baseName(normalizePath(point));

  const choosePath = (path: string) => {
    setChoosing(null);
    change({ path, ...(!mount && point === NEW_MOUNT.point ? { point: `${NEW_MOUNT.point}${baseName(path)}` } : {}) });
  };
  const choosePoint = (path: string) => {
    setChoosing(null);
    change({ point: path });
  };

  return (
    <>
      <Stack component='form' gap='md' onSubmit={submit} maw={640}>
        <ServerFields
          form={form}
          onChange={change}
          usedKeys={usedKeys}
          trusted={trusted}
          onTrust={setServer}
          connected={connected}
          onConnected={(path) => {
            setHome(path);
            setWorked(connectionOf(form));
          }}
          disabled={saving}
          busy={testing}
          onBusy={setTesting}
        />

        <Fieldset legend={mount ? 'Folder' : 'Folders'}>
          <Stack gap='md'>
            {!connected && <Text size='sm' c='dimmed'>Test the connection first. Then the server's folders are here to choose from.</Text>}
            <Group gap='sm' align='flex-end' wrap='nowrap'>
              <TextInput
                label='Folder on the server'
                description={`The account's home${home ? `, ${home},` : ''} when empty.`}
                placeholder='/srv/films'
                {...text('path')}
              />
              <Button
                variant='default'
                leftSection={<IconFolderOpen size={16} />}
                disabled={off}
                aria-label='Choose the folder on the server'
                onClick={() => setChoosing('path')}
              >
                Choose…
              </Button>
            </Group>
            {!mount && (
              <Group gap='sm' align='flex-end' wrap='nowrap'>
                <TextInput label='Mount point' description='It is made if it is not there.' placeholder='/mnt/films' required {...text('point')} />
                <Button variant='default' leftSection={<IconFolderOpen size={16} />} disabled={off} aria-label='Choose the mount point' onClick={() => setChoosing('point')}>
                  Choose…
                </Button>
              </Group>
            )}
          </Stack>
        </Fieldset>

        <AccessFields form={form} onChange={change} owner={Number(mount?.saved.uid ?? 0)} disabled={off} />

        {error && <Alert color='red' icon={<IconAlertTriangle size={16} />} style={{ whiteSpace: 'pre-wrap' }}>{error}</Alert>}
        <Stack gap={6}>
          <Group gap='sm'>
            <Button type='submit' loading={saving} disabled={off || !changed || (touched && !!problem)}>{mount ? 'Save' : 'Mount'}</Button>
            {onCancel && <Button variant='default' disabled={saving} onClick={onCancel}>Cancel</Button>}
            {done && <Done>Saved</Done>}
          </Group>
          {touched && connected && problem && <Text size='xs' c='dimmed'>{problem}</Text>}
        </Stack>
      </Stack>

      <FolderDialog
        opened={choosing === 'path'}
        onClose={() => setChoosing(null)}
        title='Folder on the server'
        subtitle={trusted && `${form.user.trim()}@${trusted.host}`}
        icon='server-2'
        list={listServer}
        start={form.path.trim() ? [form.path.trim(), ''] : ['']}
        onChoose={choosePath}
      />
      <FolderDialog
        opened={choosing === 'point'}
        onClose={() => setChoosing(null)}
        title='Mount point'
        subtitle='Where the folder is mounted in EiN'
        icon='folder-symlink'
        list={listOwn}
        start={[pointFolder, '/']}
        newFolder={{ label: 'New folder in it', description: 'Leave it empty to mount on the chosen folder itself.', name: pointName }}
        onChoose={choosePoint}
      />
    </>
  );
}
