import { Alert, Button, Group, Loader, Stack, Text, TextInput, Title } from '@mantine/core';
import { useSignals } from '@preact/signals-react/runtime';
import { IconAlertCircle, IconAlertTriangle, IconCircleCheck, IconPlugOff } from '@tabler/icons-react';
import { type FormEvent, type ReactNode, useEffect, useState } from 'react';
import { Navigate, useParams } from 'react-router-dom';
import type { AppSignIn } from '@ein/api';
import { FrontPage } from '../components/Layout/FrontPage.tsx';
import { connectPath, suggestedName } from '../lib/app-sign-in.ts';
import { loginUrlFor } from '../lib/login-return.ts';
import { shq } from '../lib/shquote.ts';
import { execCommand } from '../signals/shell-client.ts';
import { isAuthenticated } from '../signals/user.ts';

/** The page's one heading with its icon, and what is said under it. */
const Said = ({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) => (
  <Stack gap='md'>
    <Group gap='xs' wrap='nowrap'>
      {icon}
      <Title order={2} size='h4'>{title}</Title>
    </Group>
    {children}
  </Stack>
);

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err)).replace(/^app-sign-in: /, '');

/**
 * `/connect/<token>`: where Nextcloud's app sends its person to be let in (`app-sign-in`). It says
 * which app asks and as whom it would act, asks what to call the phone, and lets the app in or not;
 * the app notices by itself. A visitor who is not signed in signs in first and comes back here.
 */
export default function ConnectPage() {
  useSignals();
  const { token = '' } = useParams();
  return isAuthenticated.value ? <Connect key={token} token={token} /> : <Navigate to={loginUrlFor(connectPath(token))} replace />;
}

function Connect({ token }: { token: string }) {
  const [app, setApp] = useState<AppSignIn | null>(null);
  const [gone, setGone] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState<'allow' | 'refuse' | null>(null);
  const [error, setError] = useState('');
  const [refused, setRefused] = useState(false);

  useEffect(() => {
    let cancelled = false;
    execCommand<AppSignIn>(`app-sign-in ${shq(token)}`).then(
      async (found) => {
        const suggested = await suggestedName(found.kind, navigator);
        if (cancelled) return;
        setName(suggested);
        setApp(found);
      },
      (err) => !cancelled && setGone(errorText(err)),
    );
    return () => {
      cancelled = true;
    };
  }, [token]);

  const answer = async (what: 'allow' | 'refuse') => {
    setBusy(what);
    setError('');
    try {
      const answered = await execCommand<AppSignIn>(`app-sign-in ${shq(token)} ${what === 'allow' ? `--allow ${shq(name.trim())}` : '--refuse'}`);
      setApp(answered);
      setRefused(what === 'refuse');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (name.trim()) void answer('allow');
  };

  if (gone) {
    return (
      <FrontPage>
        <Said icon={<IconPlugOff size={22} />} title='No app waits here'>
          <Text size='sm' c='dimmed'>{`${gone[0].toUpperCase()}${gone.slice(1)}.`}</Text>
        </Said>
      </FrontPage>
    );
  }

  if (!app) {
    return (
      <FrontPage>
        <Group gap='sm' wrap='nowrap'>
          <Loader size='sm' />
          <Text>Looking up the app…</Text>
        </Group>
      </FrontPage>
    );
  }

  if (refused) {
    return (
      <FrontPage>
        <Said icon={<IconPlugOff size={22} />} title={`${app.app} was not let in`}>
          <Text size='sm' c='dimmed'>You can close this page. If it was not you who asked, nothing more is needed.</Text>
        </Said>
      </FrontPage>
    );
  }

  if (app.allowed) {
    return (
      <FrontPage>
        <Said icon={<IconCircleCheck size={22} color='var(--mantine-color-teal-filled)' />} title='Go back to the app'>
          <Text size='sm'>
            {app.app} is let in as <b>{app.username}</b>. {app.uploads
              ? (
                <>
                  When you turn on its automatic upload, the photos go into <b>{app.uploads.label}</b> in EiN.
                </>
              )
              : 'What it uploads goes into your home folder.'}
          </Text>
          <Text size='sm' c='dimmed'>To sign the app out, open your profile here and look under Security.</Text>
        </Said>
      </FrontPage>
    );
  }

  if (app.kind === 'desktop') {
    return (
      <FrontPage>
        <Said icon={<IconPlugOff size={22} />} title='Not on a computer yet'>
          <Text size='sm'>{app.app} cannot keep a folder in sync with EiN yet. On a phone it can.</Text>
          <Button variant='default' loading={busy === 'refuse'} onClick={() => answer('refuse')}>Don't let it in</Button>
        </Said>
      </FrontPage>
    );
  }

  return (
    <FrontPage>
      <Stack component='form' gap='md' onSubmit={submit}>
        <Stack gap={4}>
          <Title order={2} size='h4'>Let {app.kind === 'other' ? 'an app' : app.app} in?</Title>
          <Text size='sm'>
            It can then read, change and delete the files you can, as <b>{app.username}</b>. It never sees your password.
          </Text>
        </Stack>

        {app.elsewhere && (
          <Alert icon={<IconAlertTriangle size={16} />} color='yellow' variant='light'>
            The app asked from another address than this page{app.from ? ` (${app.from})` : ''}. Go on only if you just started signing in with it yourself.
          </Alert>
        )}
        {error && <Alert icon={<IconAlertCircle size={16} />} color='red' variant='light'>{error}</Alert>}

        <TextInput
          label={app.kind === 'other' ? 'Call it' : 'Call this phone'}
          description={app.kind === 'other' ? 'How you know it in your profile' : 'Its photos are kept under this name'}
          value={name}
          onChange={(event) => setName(event.currentTarget.value)}
          maxLength={80}
          size='md'
          disabled={busy !== null}
        />
        <Group grow>
          <Button variant='default' size='md' loading={busy === 'refuse'} disabled={busy !== null} onClick={() => answer('refuse')}>Don't allow</Button>
          <Button type='submit' size='md' loading={busy === 'allow'} disabled={busy !== null || !name.trim()}>Allow</Button>
        </Group>
      </Stack>
    </FrontPage>
  );
}
