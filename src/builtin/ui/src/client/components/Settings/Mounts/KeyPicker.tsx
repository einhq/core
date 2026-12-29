import { Alert, Button, Group, Select, Stack } from '@mantine/core';
import { IconAlertTriangle, IconKey } from '@tabler/icons-react';
import { useState } from 'react';
import { describeNodeError } from '../../../lib/access.ts';
import { keyLabel, type NewKeyType } from '../../../lib/mounts.ts';
import type { MountKeys } from './useMountKeys.ts';

type KeyPickerProps = {
  keys: MountKeys;
  /** The private key's path; empty while none is chosen. */
  value: string;
  onChange: (path: string) => void;
  /** The type a new key gets. */
  newType: NewKeyType;
  disabled?: boolean;
};

/** The key a mount signs in with, since nobody is there to type a password: one that is there or a new one. */
export function KeyPicker({ keys, value, onChange, newType, disabled }: KeyPickerProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const make = async () => {
    setBusy(true);
    setError(null);
    try {
      onChange(await keys.make(newType));
    } catch (err) {
      setError(describeNodeError(err));
    } finally {
      setBusy(false);
    }
  };

  const options = [...new Set([...keys.types.keys(), ...(value ? [value] : [])])];
  const problem = error ?? keys.error;
  return (
    <Stack gap={6}>
      <Group gap='sm' align='flex-end'>
        <Select
          label='Key'
          description='EiN signs in with a key, as it reconnects by itself.'
          placeholder='Choose a key, or make one'
          style={{ flex: 1, minWidth: 220 }}
          data={options.map((path) => ({ value: path, label: keyLabel(path, keys.types.get(path)) }))}
          value={value || null}
          disabled={disabled || busy}
          nothingFoundMessage='No keys yet'
          onChange={(next) => onChange(next ?? '')}
        />
        <Button variant='default' leftSection={<IconKey size={16} />} loading={busy} disabled={disabled} onClick={make}>New key</Button>
      </Group>
      {problem && <Alert color='red' p='xs' icon={<IconAlertTriangle size={16} />}>{problem}</Alert>}
    </Stack>
  );
}
