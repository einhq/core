import { Alert, Anchor, Button, Code, CopyButton, Group, Paper, PasswordInput, Stack, Text } from '@mantine/core';
import { IconAlertTriangle, IconCheck, IconCopy, IconKey } from '@tabler/icons-react';
import { useEffect, useState } from 'react';
import type { SshCopyIdResult } from '@ein/api';
import { describeNodeError } from '../../../lib/access.ts';
import { installKeyCommand, isRefusal, type MountForm, type TrustedServer } from '../../../lib/mounts.ts';
import { shq } from '../../../lib/shquote.ts';
import { execCommand } from '../../../signals/shell-client.ts';

type KeyInstallerProps = {
  form: MountForm;
  server: TrustedServer;
  /** The key was put there just before, and is still not taken. */
  installed: boolean;
  disabled: boolean;
  onBusy: (busy: boolean) => void;
  onInstalled: () => Promise<void>;
};

/**
 * Puts the key on a server that does not take it yet: with the account's password, which goes to
 * the server once and is kept nowhere, or by hand, with the line to add shown. The server's host
 * key is trusted by now, so the password reaches no other machine.
 */
export function KeyInstaller({ form, server, installed, disabled, onBusy, onInstalled }: KeyInstallerProps) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [byHand, setByHand] = useState(false);
  const [line, setLine] = useState('');
  const user = form.user.trim();

  useEffect(() => {
    let current = true;
    setLine('');
    if (form.key) execCommand<string>(`cat ${shq(`${form.key}.pub`)}`).then((text) => current && setLine(String(text).trim())).catch(() => {});
    return () => {
      current = false;
    };
  }, [form.key]);

  const install = async () => {
    if (!password || disabled) return;
    onBusy(true);
    setError(null);
    try {
      await execCommand<SshCopyIdResult>(installKeyCommand(form, server), { stdin: password });
    } catch (err) {
      setError(isRefusal(err) ? `The server does not let ${user} in with this password.` : describeNodeError(err));
      onBusy(false);
      return;
    } finally {
      setPassword('');
    }
    await onInstalled();
  };

  if (!form.key) {
    return (
      <Alert color='yellow' icon={<IconAlertTriangle size={16} />}>The server is there, but does not let {user} in. Choose a key above, or make one, and test again.</Alert>
    );
  }
  return (
    <Paper withBorder p='md' radius='md' role='group' aria-label='Put the key on the server'>
      <Stack gap='sm'>
        {installed
          ? (
            <Alert color='yellow' p='xs' icon={<IconAlertTriangle size={16} />}>
              The key is on the server, but is still not taken. The server may not allow keys, or others may write in {user}'s home there, which SSH servers refuse.
            </Alert>
          )
          : (
            <>
              <Text size='sm'>The server is there, but does not know this key yet. With {user}'s password EiN puts it there for you.</Text>
              <Group gap='sm' align='flex-end'>
                <PasswordInput
                  label={`Password of ${user} on the server`}
                  description='Used once, to add the key. It is not saved.'
                  style={{ flex: 1, minWidth: 220 }}
                  autoComplete='off'
                  value={password}
                  disabled={disabled}
                  onChange={(event) => setPassword(event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter') return;
                    event.preventDefault();
                    void install();
                  }}
                />
                <Button leftSection={<IconKey size={16} />} disabled={disabled || !password} onClick={() => void install()}>Add the key</Button>
              </Group>
            </>
          )}
        {error && <Alert color='red' p='xs' icon={<IconAlertTriangle size={16} />}>{error}</Alert>}
        {line && !byHand && (
          <Anchor component='button' type='button' size='sm' ta='left' onClick={() => setByHand(true)}>{installed ? 'Show the key' : 'Add it by hand instead'}</Anchor>
        )}
        {line && byHand && (
          <Stack gap={4}>
            <Text size='xs' c='dimmed'>
              This line goes in <Code>~/.ssh/authorized_keys</Code> of {user} on the server. Then test the connection again.
            </Text>
            <Group gap='xs' wrap='nowrap' align='flex-start'>
              <Code block style={{ flex: 1, minWidth: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{line}</Code>
              <CopyButton value={line}>
                {({ copied, copy }) => (
                  <Button variant='default' size='xs' leftSection={copied ? <IconCheck size={14} /> : <IconCopy size={14} />} onClick={copy}>
                    {copied ? 'Copied' : 'Copy'}
                  </Button>
                )}
              </CopyButton>
            </Group>
          </Stack>
        )}
      </Stack>
    </Paper>
  );
}
