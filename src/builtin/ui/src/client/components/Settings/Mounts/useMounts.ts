import { useCallback, useEffect } from 'react';
import type { MountEntry } from '@ein/api';
import { useEventDrivenData } from '../../../hooks/useNodeEvents.ts';
import { execCommand } from '../../../signals/shell-client.ts';

const loadMounts = async (): Promise<MountEntry[]> => await execCommand<MountEntry[]>('mount --saved') ?? [];

/** Why each mount that does not answer does not, by its mount point. */
const loadProblems = async (): Promise<Map<string, string>> => {
  const mounts = await execCommand<MountEntry[]>('mount --check') ?? [];
  return new Map(mounts.flatMap(({ path, problem }) => problem ? [[path, problem]] : []));
};

export type Mounts = {
  mounts: MountEntry[];
  /** Undefined until every mount has been asked, which waits for a server that is away. */
  problems?: Map<string, string>;
  loading: boolean;
  error: Error | null;
  /** Run a command that changes the mounts, and load them again whether it succeeded or not. */
  run: <T = unknown>(command: string) => Promise<T>;
};

/** Every mount, also those saved and not mounted, and which of them do not answer; again when the window regains focus. */
export function useMounts(): Mounts {
  const list = useEventDrivenData(loadMounts);
  const check = useEventDrivenData(loadProblems);
  const { bump: bumpList, refetch } = list;
  const { bump: bumpCheck } = check;

  useEffect(() => {
    const onFocus = () => {
      bumpList();
      bumpCheck();
    };
    globalThis.addEventListener('focus', onFocus);
    return () => globalThis.removeEventListener('focus', onFocus);
  }, [bumpList, bumpCheck]);

  const run = useCallback(async <T = unknown>(command: string): Promise<T> => {
    try {
      return await execCommand<T>(command) as T;
    } finally {
      await refetch();
      bumpCheck();
    }
  }, [refetch, bumpCheck]);

  return { mounts: list.data ?? [], problems: check.data ?? undefined, loading: list.loading, error: list.error, run };
}
