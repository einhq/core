import { Avatar, Button, Group, Stack, Text } from '@mantine/core';
import { IconFile, IconFolder, IconPinned } from '@tabler/icons-react';
import { useState } from 'react';
import type { AccessException, AccessPreset } from '@ein/api';
import { thumbnailUrl } from '../../lib/derivatives.ts';
import { typeFromPath } from '../../lib/node-entry.ts';

/** How many are listed before "Show all". */
const FIRST = 5;

const REACH: Record<AccessPreset, string> = {
  private: 'Private',
  shared: 'Different access',
  everyone: 'Open to visitors',
};

/** A picture's thumbnail, or the icon of what it is. */
function ExceptionThumb({ exception }: { exception: AccessException }) {
  const media = exception.type === 'file' && typeFromPath(exception.path) !== undefined;
  return (
    <Avatar size={36} radius='sm' src={media ? thumbnailUrl(exception.path, true) : undefined} alt='' style={{ flex: 'none' }}>
      {exception.type === 'file' ? <IconFile size={18} /> : <IconFolder size={18} />}
    </Avatar>
  );
}

type ExceptionsSectionProps = {
  exceptions: AccessException[];
  /** All of them the reader can see, of which `exceptions` is the first part. */
  count: number;
  /** What the node is called in a sentence: `album`. */
  noun: string;
  editable: boolean;
  /** Give these the node's access, and let its changes reach them again. */
  onFollow: (paths: string[]) => Promise<void>;
  /** The same for every one of them, those not in `exceptions` too. */
  onFollowAll: () => Promise<void>;
};

/**
 * What inside the node has its own access: the photos someone shared apart in a shared album.
 * The node's access, and its links, do not reach them until they are given its access again. Private
 * media says the private group it is in, and giving all of them the node's access leaves it alone.
 */
export function ExceptionsSection({ exceptions, count, noun, editable, onFollow, onFollowAll }: ExceptionsSectionProps) {
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const shown = all ? exceptions : exceptions.slice(0, FIRST);

  const follow = async (key: string, apply: () => Promise<void>) => {
    setBusy(key);
    try {
      await apply();
    } finally {
      setBusy(null);
    }
  };

  return (
    <Stack gap='xs'>
      <Group gap='sm' wrap='nowrap'>
        <IconPinned size={18} style={{ flex: 'none' }} />
        <Text size='xs' c='dimmed' style={{ flex: 1 }}>
          {count === 1 ? 'This has' : 'These have'} {count === 1 ? 'its' : 'their'} own access: changes to the {noun}'s access, and its link, do not reach{' '}
          {count === 1 ? 'it' : 'them'}.
        </Text>
        {editable && count > 1 && !exceptions.every((exception) => exception.privateIn) && (
          <Button
            variant='subtle'
            size='compact-xs'
            loading={busy === '*'}
            disabled={busy !== null}
            onClick={() => follow('*', onFollowAll)}
            style={{ flex: 'none' }}
          >
            All with the {noun}'s access
          </Button>
        )}
      </Group>

      <Stack gap={6}>
        {shown.map((exception) => (
          <Group key={exception.path} gap='sm' wrap='nowrap'>
            <ExceptionThumb exception={exception} />
            <Stack gap={0} style={{ flex: 1, minWidth: 0 }}>
              <Text size='sm' truncate>{exception.name}</Text>
              <Text size='xs' c='dimmed'>{exception.privateIn ? `Private, in ${exception.privateIn}` : REACH[exception.preset]}</Text>
            </Stack>
            {editable && (
              <Button
                variant='subtle'
                color='gray'
                size='compact-xs'
                title={exception.privateIn ? 'Makes it not private' : undefined}
                loading={busy === exception.path}
                disabled={busy !== null}
                onClick={() => follow(exception.path, () => onFollow([exception.path]))}
                style={{ flex: 'none' }}
              >
                Same access as the {noun}
              </Button>
            )}
          </Group>
        ))}
      </Stack>

      {!all && exceptions.length > FIRST && (
        <Button variant='subtle' size='compact-xs' onClick={() => setAll(true)} style={{ alignSelf: 'flex-start' }}>
          Show all {exceptions.length}
        </Button>
      )}
      {count > exceptions.length && (all || exceptions.length <= FIRST) && <Text size='xs' c='dimmed'>And {count - exceptions.length} more.</Text>}
    </Stack>
  );
}
