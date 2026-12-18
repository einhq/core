import { useSignals } from '@preact/signals-react/runtime';
import { accessModalLink, accessModalPath, closeAccessModal, type ShareLinkOptions } from '@ein/ui/signals';
import { useEffect, useState } from 'react';
import { AccessModal } from './AccessModal.tsx';

/** The node the dialog is drawing, how its links open it, and which opening of it this is. */
type Session = { path: string; link: ShareLinkOptions | null; opening: number };

/**
 * The one access dialog, mounted at the app root.
 *
 * `AccessButton` only asks for it, because the button is normally a `Menu.Item`
 * and a dialog rendered inside a menu dropdown is unmounted the moment the menu
 * closes.
 *
 * The session outlives the request that opened it so the dialog can fade out
 * rather than vanish, and its opening number keys the dialog: every opening
 * gets a fresh one, so a draft abandoned with Cancel is never what the next
 * opening shows while it reads the node again.
 */
export function AccessModalHost() {
  useSignals();
  const path = accessModalPath.value;
  const [session, setSession] = useState<Session | null>(null);

  useEffect(() => {
    if (path !== null) setSession((current) => ({ path, link: accessModalLink.value, opening: (current?.opening ?? 0) + 1 }));
  }, [path]);

  if (!session) return null;

  return <AccessModal key={session.opening} path={session.path} link={session.link ?? undefined} opened={path !== null} onClose={closeAccessModal} />;
}
