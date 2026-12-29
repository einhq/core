import { Alert, Button, Group, Select, Stack } from '@mantine/core';
import { IconAlertTriangle, IconKey } from '@tabler/icons-react';
import { useCallback, useEffect, useState } from 'react';
import type { SshKeyPairCreated } from '@ein/api';
import { describeNodeError } from '../../../lib/access.ts';
import { keyLabel, KEYS_FOLDER, keysAmong } from '../../../lib/mounts.ts';
import type { NodeChildEntry } from '../../../lib/node-entry.ts';
import { shq } from '../../../lib/shquote.ts';
import { execCommand } from '../../../signals/shell-client.ts';

type KeyPickerProps = {
  /** The private key's path; empty while none is chosen. */
  value: string;
  onChange: (path: string) => void;
  /** The keys the saved mounts use, wherever they are. */
  used: string[];
  disabled?: boolean;
};

/** The key made here when there is none by that name yet. */
const NEW_KEY = 'mounts';

/** The names in a folder; none when it is not there. */
const namesIn = async (folder: string): Promise<string[]> => (await execCommand<NodeChildEntry[]>(`ls -lA ${shq(folder)}`).catch(() => []) ?? []).map(({ name }) => name);

/** The key pairs in the administrator's `~/.ssh`, and in that of the account signed in, by the private key's path. */
const loadKeys = async (): Promise<string[]> => {
  const own = `${String(await execCommand<string>('echo ~')).trim()}/.ssh`;
  const folders = [...new Set([KEYS_FOLDER, own])];
  return (await Promise.all(folders.map(async (folder) => keysAmong(folder, await namesIn(folder))))).flat();
};

/**
 * The key a mount signs in with, since nobody is there to type a password: one that is there or a
 * new one, which is made in the administrator's `~/.ssh` whoever is signed in.
 */
export function KeyPicker({ value, onChange, used, disabled }: KeyPickerProps) {
  const [keys, setKeys] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setKeys(await loadKeys());
    } catch (err) {
      setError(describeNodeError(err));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const make = async () => {
    setBusy(true);
    setError(null);
    try {
      let name = NEW_KEY;
      const names = await namesIn(KEYS_FOLDER);
      for (let number = 2; names.includes(name) || names.includes(`${name}.pub`); number++) name = `${NEW_KEY}-${number}`;
      const path = `${KEYS_FOLDER}/${name}`;
      await execCommand(`mkdir -p ${KEYS_FOLDER}`);
      await execCommand(`chmod 700 ${KEYS_FOLDER}`);
      await execCommand<SshKeyPairCreated>(`ssh-keygen -q -N '' -C mounts@ein -f ${shq(path)}`);
      await execCommand(`chown admin:admin ${KEYS_FOLDER} ${shq(path)} ${shq(`${path}.pub`)}`);
      await load();
      onChange(path);
    } catch (err) {
      setError(describeNodeError(err));
    } finally {
      setBusy(false);
    }
  };

  const options = [...new Set([...keys, ...used, ...(value ? [value] : [])])];
  return (
    <Stack gap={6}>
      <Group gap='sm' align='flex-end'>
        <Select
          label='Key'
          description='EiN signs in with a key, as it reconnects by itself.'
          placeholder='Choose a key, or make one'
          style={{ flex: 1, minWidth: 220 }}
          data={options.map((path) => ({ value: path, label: keyLabel(path) }))}
          value={value || null}
          disabled={disabled || busy}
          nothingFoundMessage='No keys yet'
          onChange={(next) => onChange(next ?? '')}
        />
        <Button variant='default' leftSection={<IconKey size={16} />} loading={busy} disabled={disabled} onClick={make}>New key</Button>
      </Group>
      {error && <Alert color='red' p='xs' icon={<IconAlertTriangle size={16} />}>{error}</Alert>}
    </Stack>
  );
}
