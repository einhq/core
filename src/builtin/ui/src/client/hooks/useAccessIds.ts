import { signal } from '@preact/signals-react';
import { useSignals } from '@preact/signals-react/runtime';
import { useEffect } from 'react';
import type { AccessIds } from '../lib/access.ts';
import { execCommand } from '../signals/shell-client.ts';
import type { Whoami as WhoamiResult } from '@ein/api';
export type { GroupEntry, Whoami as WhoamiResult } from '@ein/api';

// Fetched once per page load; access ids only change on login/logout, which
// load the page again.
const accessIds = signal<AccessIds | null>(null);
let pending: Promise<AccessIds | null> | null = null;

async function fetchAccessIds(): Promise<AccessIds | null> {
  try {
    const who = await execCommand<WhoamiResult>('user-whoami');
    if (!who || typeof who.uid !== 'number') {
      return null;
    }
    return {
      uid: who.uid,
      gids: who.gids,
      ...(who.adminGids?.length ? { adminGids: who.adminGids } : {}),
      admin: who.admin === true,
      ...(who.showAs ? { showAs: who.showAs.gid } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * The reader's uid and group ids, fetched once per page load; null when they cannot be read, and
 * the next call then asks again.
 */
export const loadAccessIds = (): Promise<AccessIds | null> =>
  pending ??= fetchAccessIds().then((result) => {
    if (result) accessIds.value = result;
    else pending = null;
    return result;
  });

/** The reader's uid and group ids — the guest's too, whom `canAccess` never lets write, nor a sign-in shown as a group; null until they are read. */
export function useAccessIds(): AccessIds | null {
  useSignals();

  useEffect(() => {
    void loadAccessIds();
  }, []);

  return accessIds.value;
}
