import { Alert, Button, Code, Fieldset, Group, Paper, Stack, Text, TextInput } from '@mantine/core';
import { IconAlertTriangle, IconPlugConnected, IconShieldCheck } from '@tabler/icons-react';
import { useState } from 'react';
import type { SftpListing, SshHostKey } from '@ein/api';
import { describeNodeError } from '../../../lib/access.ts';
import { connectionProblem, foldersCommand, isRefusal, isServer, type MountForm, newKeyTypeFor, scanCommand, type TrustedServer } from '../../../lib/mounts.ts';
import { execCommand } from '../../../signals/shell-client.ts';
import { Done } from '../Accounts/PanelParts.tsx';
import { KeyInstaller } from './KeyInstaller.tsx';
import { KeyPicker } from './KeyPicker.tsx';
import { useMountKeys } from './useMountKeys.ts';

type ServerFieldsProps = {
  form: MountForm;
  onChange: (part: Partial<MountForm>) => void;
  /** The keys the saved mounts use. */
  usedKeys: string[];
  /** The server trusted already; it is asked about again when it shows another key or turns out to need SHA-1. */
  trusted?: TrustedServer;
  onTrust: (server: TrustedServer) => void;
  /** Whether the connection as it stands in the form has worked. */
  connected: boolean;
  /** Signing in worked; `home` is the account's home there. */
  onConnected: (home: string) => void;
  /** While the mount is saved. */
  disabled: boolean;
  busy: boolean;
  onBusy: (busy: boolean) => void;
};

/**
 * The connection to the server, tried before anything else is chosen: its host key, and SHA-1 when
 * it has nothing newer, are put to the administrator once, and then the account is signed in to.
 * When the server does not take the key, `KeyInstaller` puts it there.
 */
export function ServerFields({ form, onChange, usedKeys, trusted, onTrust, connected, onConnected, disabled, busy, onBusy }: ServerFieldsProps) {
  const keys = useMountKeys(usedKeys);
  const [shown, setShown] = useState<SshHostKey | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The server did not take the key; `installed` when it was put there just before. */
  const [refused, setRefused] = useState<{ installed: boolean } | null>(null);
  const [touched, setTouched] = useState(false);
  const [tried, setTried] = useState(false);
  const off = disabled || busy;
  const problem = connectionProblem(form);
  const known = isServer(form, trusted) ? trusted : undefined;

  const change = (part: Partial<MountForm>) => {
    setShown(null);
    setError(null);
    setRefused(null);
    setTried(false);
    onChange(part);
  };
  const text = (key: 'host' | 'port' | 'user') => ({
    value: form[key],
    disabled: off,
    autoComplete: 'off',
    onChange: (event: { currentTarget: { value: string } }) => change({ [key]: event.currentTarget.value }),
    onKeyDown: (event: { key: string; preventDefault: () => void }) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      test();
    },
  });

  const attempt = async (action: () => Promise<void>) => {
    onBusy(true);
    setError(null);
    setRefused(null);
    setTried(false);
    try {
      await action();
    } catch (err) {
      setError(describeNodeError(err));
    } finally {
      onBusy(false);
    }
  };

  const signIn = async (server: TrustedServer, installed = false) => {
    setShown(null);
    onTrust(server);
    let home: SftpListing | undefined;
    try {
      home = await execCommand<SftpListing>(foldersCommand(form, server));
    } catch (err) {
      if (!isRefusal(err)) throw err;
      setRefused({ installed });
      return;
    }
    if (!home) throw new Error('the server did not answer');
    setTried(true);
    onConnected(home.path);
  };
  const serverOf = (key: SshHostKey): TrustedServer => ({ host: form.host.trim(), port: String(key.port), hostkey: key.fingerprint, legacy: key.legacy === true });

  const test = () => {
    setTouched(true);
    if (problem) return;
    void attempt(async () => {
      setShown(null);
      const key = await execCommand<SshHostKey>(scanCommand(form));
      if (!key) throw new Error('the server did not answer');
      const accepted = known && known.hostkey === key.fingerprint && (known.legacy || !key.legacy);
      if (accepted) await signIn(serverOf(key));
      else setShown(key);
    });
  };

  return (
    <Fieldset legend='Server'>
      <Stack gap='md'>
        <Group gap='sm' align='flex-start' wrap='nowrap'>
          <TextInput label='Server' placeholder='nas.local' required style={{ flex: 1 }} {...text('host')} />
          <TextInput label='Port' inputMode='numeric' w={90} {...text('port')} />
        </Group>
        <TextInput label='Account on the server' placeholder='anna' required {...text('user')} />
        <KeyPicker keys={keys} value={form.key} newType={newKeyTypeFor(known)} disabled={off} onChange={(key) => change({ key })} />

        {shown && (
          <Paper withBorder p='md' radius='md' role='group' aria-label='Host key'>
            <Stack gap='sm'>
              {known && known.hostkey !== shown.fingerprint && (
                <Alert color='red' p='xs' icon={<IconAlertTriangle size={16} />}>
                  The server showed another key before. Go on only if you know why, such as that it was installed anew.
                </Alert>
              )}
              <Text size='sm'>
                The server shows this {shown.type} key. Trust it if it is the server's own, which <Code>ssh-keygen -l</Code> on the server tells:
              </Text>
              <Code block style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{shown.fingerprint}</Code>
              {shown.legacy && (
                <Alert color='yellow' p='xs' icon={<IconAlertTriangle size={16} />} title='An old server'>
                  It has only the outdated SHA-1 algorithms, which protect the connection less well. Accept them if it cannot be updated and you trust the network between.
                </Alert>
              )}
              <Group gap='sm'>
                <Button leftSection={<IconShieldCheck size={16} />} loading={busy} disabled={disabled} onClick={() => void attempt(() => signIn(serverOf(shown)))}>
                  {shown.legacy ? 'Trust and accept SHA-1' : 'Trust and connect'}
                </Button>
                <Button variant='default' disabled={off} onClick={() => setShown(null)}>Cancel</Button>
              </Group>
            </Stack>
          </Paper>
        )}
        {refused && known && (
          <KeyInstaller
            form={form}
            server={known}
            keyType={keys.types.get(form.key)}
            installed={refused.installed}
            disabled={off}
            onBusy={onBusy}
            onInstalled={() => attempt(() => signIn(known, true))}
            onMakeRsa={() =>
              attempt(async () => {
                onChange({ key: await keys.make('rsa') });
                // The server cannot know a key made just now, so it is not asked.
                setRefused({ installed: false });
              })}
          />
        )}
        {error && <Alert color='red' icon={<IconAlertTriangle size={16} />} style={{ whiteSpace: 'pre-wrap' }}>{error}</Alert>}

        {!shown && (
          <Stack gap={6}>
            <Group gap='sm'>
              <Button
                variant={connected || refused ? 'default' : 'filled'}
                leftSection={<IconPlugConnected size={16} />}
                loading={busy}
                disabled={disabled || (touched && !!problem)}
                onClick={test}
              >
                Test connection
              </Button>
              {connected && tried && <Done>{known?.legacy ? 'Connected, with SHA-1' : 'Connected'}</Done>}
            </Group>
            {touched && problem && <Text size='xs' c='dimmed'>{problem}</Text>}
          </Stack>
        )}
      </Stack>
    </Fieldset>
  );
}
