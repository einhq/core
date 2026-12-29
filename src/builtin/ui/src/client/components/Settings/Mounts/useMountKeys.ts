import { useCallback, useEffect, useState } from 'react';
import type { SshKeyFingerprint, SshKeyPairCreated } from '@ein/api';
import { describeNodeError } from '../../../lib/access.ts';
import { KEYS_FOLDER, keysAmong, newKeyCommand, type NewKeyType } from '../../../lib/mounts.ts';
import type { NodeChildEntry } from '../../../lib/node-entry.ts';
import { shq } from '../../../lib/shquote.ts';
import { execCommand } from '../../../signals/shell-client.ts';

/** The key made here when there is none by that name yet. */
const NEW_KEY = 'mounts';

/** The names in the folder of the mounts' keys; none when it is not there. */
const namesThere = async (): Promise<string[]> => (await execCommand<NodeChildEntry[]>(`ls -lA ${shq(KEYS_FOLDER)}`).catch(() => []) ?? []).map(({ name }) => name);

/** The key's type, such as `RSA`; undefined for one that is gone or cannot be read. */
const typeOf = async (path: string): Promise<string | undefined> => (await execCommand<SshKeyFingerprint>(`ssh-keygen -l -f ${shq(path)}`).catch(() => undefined))?.type;

export type MountKeys = {
  /** Each key's type by the private key's path; undefined for a key that cannot be read. */
  types: ReadonlyMap<string, string | undefined>;
  error: string | null;
  /** Makes a key in the administrator's `~/.ssh`, whoever is signed in, and answers its path. */
  make: (type: NewKeyType) => Promise<string>;
};

/** The keys a mount can sign in with: those in the administrator's `~/.ssh`, and those in `used`, wherever they are. */
export function useMountKeys(used: readonly string[]): MountKeys {
  const [types, setTypes] = useState<MountKeys['types']>(new Map());
  const [error, setError] = useState<string | null>(null);
  const others = JSON.stringify(used);

  const load = useCallback(async () => {
    try {
      const paths = [...new Set([...keysAmong(KEYS_FOLDER, await namesThere()), ...JSON.parse(others) as string[]])];
      setTypes(new Map(await Promise.all(paths.map(async (path) => [path, await typeOf(path)] as const))));
      setError(null);
    } catch (err) {
      setError(describeNodeError(err));
    }
  }, [others]);
  useEffect(() => {
    void load();
  }, [load]);

  const make = async (type: NewKeyType): Promise<string> => {
    let name = NEW_KEY;
    const names = await namesThere();
    for (let number = 2; names.includes(name) || names.includes(`${name}.pub`); number++) name = `${NEW_KEY}-${number}`;
    const path = `${KEYS_FOLDER}/${name}`;
    await execCommand(`mkdir -p ${KEYS_FOLDER}`);
    await execCommand(`chmod 700 ${KEYS_FOLDER}`);
    await execCommand<SshKeyPairCreated>(newKeyCommand(path, type));
    await execCommand(`chown admin:admin ${KEYS_FOLDER} ${shq(path)} ${shq(`${path}.pub`)}`);
    await load();
    return path;
  };

  return { types, error, make };
}
