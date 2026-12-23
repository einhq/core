import { Text } from '@mantine/core';
import { useEffect, useState } from 'react';
import { countOf } from '../../lib/count-of.ts';
import { formatClock } from '../../lib/format.ts';
import type { UploadPause } from '../../lib/upload-queue.ts';

/** What a paused upload needs to go on: this tab, and the parts the server holds, counted down to when it removes the first. */
export function PausedNote({ pause }: { pause: UploadPause }) {
  const { partial, expiresAt } = pause;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (expiresAt === undefined) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [expiresAt]);

  const left = expiresAt === undefined ? undefined : expiresAt - now;
  const files = countOf(partial, 'file', 'files');
  return (
    <Text size='xs' c='dimmed'>
      Keep this tab open to resume.
      {left !== undefined && left > 0 && (
        <>
          {' '}
          {files} sent in part can go on from there for{' '}
          <Text span inherit fw={500} c='var(--mrx-text-primary)' style={{ fontVariantNumeric: 'tabular-nums' }}>{formatClock(left / 1000)}</Text>
          , then {partial === 1 ? 'it starts' : 'they start'} over.
        </>
      )}
      {left !== undefined && left <= 0 && ` The time to go on with ${files} sent in part has run out: what is gone from the server is sent from the start.`}
    </Text>
  );
}
