import { ActionIcon, Button, Group, Loader, Stack, Text, TextInput, Tooltip } from '@mantine/core';
import { IconCheck, IconCopy, IconDeviceMobile, IconPlus, IconTrash } from '@tabler/icons-react';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import type { AppPassword } from '@ein/api';
import { describeNodeError } from '../../../lib/access.ts';
import { lastUsedText } from '../../../lib/app-sign-in.ts';
import { copyText } from '../../../lib/clipboard.ts';
import { shq } from '../../../lib/shquote.ts';
import { notify } from '../../../signals/notify.ts';
import { execCommand } from '../../../signals/shell-client.ts';
import { Note, PanelSection } from './PanelParts.tsx';

type AppPasswordsProps = {
  /** Whose they are, for an administrator; your own without it. */
  username?: string;
};

/**
 * The phones and apps let in with a password of their own (`app-password`), each taken back on its
 * own. Your own can be made here too, for an app that asks for a username and password; an
 * administrator sees and takes back another's, and makes none.
 */
export function AppPasswords({ username }: AppPasswordsProps) {
  const [entries, setEntries] = useState<AppPassword[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [made, setMade] = useState<AppPassword | null>(null);
  const command = `app-password${username === undefined ? '' : ` --user ${shq(username)}`}`;

  useEffect(() => {
    let cancelled = false;
    execCommand<AppPassword[]>(command).then(
      (found) => !cancelled && setEntries(found),
      (err) => !cancelled && setError(describeNodeError(err)),
    );
    return () => {
      cancelled = true;
    };
  }, [command]);

  /** Run a change named `what`, and say under the list why it failed. */
  const change = async (what: string, run: () => Promise<void>) => {
    setBusy(what);
    setError(null);
    try {
      await run();
    } catch (err) {
      setError(describeNodeError(err));
    } finally {
      setBusy(null);
    }
  };

  const remove = (id: string) =>
    change(id, async () => {
      setEntries(await execCommand<AppPassword[]>(`${command} --remove ${shq(id)}`));
      if (made?.id === id) setMade(null);
    });

  const make = (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    void change('new', async () => {
      setMade(await execCommand<AppPassword>(`app-password --new ${shq(name.trim())}`));
      setName('');
      setEntries(await execCommand<AppPassword[]>(command));
    });
  };

  return (
    <PanelSection
      title='Phones and apps'
      lead='Each has a password of its own, which opens the files and nothing else. Remove one to sign it out.'
      error={error}
      onDismiss={() => setError(null)}
    >
      {entries === null ? (!error && <Loader size='sm' />) : entries.length === 0 ? <Text size='sm' c='dimmed'>None are let in.</Text> : (
        <Stack gap='xs'>
          {entries.map((entry) => (
            <Group key={entry.id} gap='sm' wrap='nowrap'>
              <IconDeviceMobile size={18} aria-hidden style={{ flex: 'none' }} />
              <Stack gap={0} style={{ flex: 1, minWidth: 0 }}>
                <Text size='sm' fw={500} truncate>{entry.label}</Text>
                <Text size='xs' c='dimmed'>{lastUsedText(entry)}</Text>
                {entry.uploads && <Text size='xs' c='dimmed' truncate title={entry.uploads.path}>Photos go into {entry.uploads.label}</Text>}
              </Stack>
              <Button
                variant='subtle'
                color='red'
                size='compact-sm'
                leftSection={<IconTrash size={14} />}
                loading={busy === entry.id}
                disabled={busy !== null}
                aria-label={`Remove ${entry.label}`}
                onClick={() => remove(entry.id)}
              >
                Remove
              </Button>
            </Group>
          ))}
        </Stack>
      )}
      {username === undefined && (
        <>
          {made?.password && <MadePassword key={made.id} label={made.label} username={made.username} password={made.password} />}
          <Group component='form' gap='sm' align='flex-end' onSubmit={make}>
            <TextInput
              label='New app password'
              description='For an app that asks for a username and password'
              placeholder='FolderSync'
              value={name}
              maxLength={80}
              onChange={(event) => setName(event.currentTarget.value)}
              disabled={busy !== null}
              style={{ flex: 1 }}
            />
            <Button type='submit' variant='default' leftSection={<IconPlus size={16} />} loading={busy === 'new'} disabled={busy !== null || !name.trim()}>Make</Button>
          </Group>
        </>
      )}
    </PanelSection>
  );
}

/** A password just made, shown this once, to copy into the app. */
function MadePassword({ label, username, password }: { label: string; username: string; password: string }) {
  const [copied, setCopied] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const copy = async () => {
    if (!(await copyText(password, input.current))) {
      notify({ message: 'The browser would not copy the password: it is selected for you to copy.', color: 'yellow' });
      return;
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <Stack gap={6}>
      <TextInput
        ref={input}
        readOnly
        label={`Password for ${label}`}
        description={`With the username ${username}`}
        value={password}
        onClick={copy}
        rightSectionPointerEvents='all'
        rightSection={
          <Tooltip label={copied ? 'Copied' : 'Copy password'} withArrow>
            <ActionIcon variant='subtle' color={copied ? 'teal' : 'gray'} onClick={copy} aria-label='Copy password'>
              {copied ? <IconCheck size={16} /> : <IconCopy size={16} />}
            </ActionIcon>
          </Tooltip>
        }
        styles={{ input: { fontFamily: 'var(--mantine-font-family-monospace)', cursor: 'pointer' } }}
      />
      <Note>It is shown only now. Copy it into the app before you leave this page.</Note>
    </Stack>
  );
}
