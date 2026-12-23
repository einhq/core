import { Box, Group, Progress, ScrollArea, Text } from '@mantine/core';
import { useSignals } from '@preact/signals-react/runtime';
import { IconClock, IconLoader2, IconPlayerPause } from '@tabler/icons-react';
import { useState } from 'react';
import { formatBytes } from '../../lib/format.ts';
import { uploadActive, uploadPaused, uploadSummary, uploadWaiting } from '../../signals/upload.ts';

const ROW_HEIGHT = 24;
/** Ten rows and a half, so that a cut row shows there are more. */
const MAX_HEIGHT = 252;
/** Rows kept above and below the ones in view. */
const OVERSCAN = 10;

/**
 * Every file not yet stored: the ones being sent, each with its progress, then the waiting ones in
 * the order they go. It scrolls once it is taller than `MAX_HEIGHT`, and only the rows near the
 * view are rendered, since a drop can be thousands of files.
 */
export function UploadList() {
  useSignals();
  const [scrolled, setScrolled] = useState(0);
  const active = uploadActive.value;
  const count = active.length + uploadSummary.value.queued;
  if (count === 0) return null;

  // The list gets shorter as files are stored, which can leave `scrolled` past its end for a moment.
  const top = Math.min(scrolled, Math.max(0, count * ROW_HEIGHT - MAX_HEIGHT));
  const start = Math.max(0, Math.floor(top / ROW_HEIGHT) - OVERSCAN);
  const end = Math.min(count, Math.ceil((top + MAX_HEIGHT) / ROW_HEIGHT) + OVERSCAN);
  const waitingStart = Math.max(start, active.length);
  const waiting = end > waitingStart ? uploadWaiting(waitingStart - active.length, end - active.length) : [];

  return (
    <ScrollArea.Autosize mah={MAX_HEIGHT} type='auto' offsetScrollbars='present' onScrollPositionChange={({ y }) => setScrolled(y)}>
      <Box pos='relative' h={count * ROW_HEIGHT}>
        <Box pos='absolute' top={start * ROW_HEIGHT} left={0} right={0}>
          {active.slice(start, end).map((item, index) => (
            <Group key={start + index} h={ROW_HEIGHT} gap='xs' wrap='nowrap'>
              {uploadPaused.value
                ? <IconPlayerPause size={14} style={{ flexShrink: 0 }} aria-label='Paused' />
                : <IconLoader2 size={14} style={{ flexShrink: 0, animation: 'spin 1s linear infinite' }} />}
              <Text size='xs' truncate title={`${item.dir}/${item.name}`} style={{ flex: 1, minWidth: 0 }}>{item.name}</Text>
              <Progress value={item.size > 0 ? (item.sent / item.size) * 100 : 0} size='xs' w={64} />
            </Group>
          ))}
          {waiting.map((item, index) => (
            <Group key={waitingStart + index} h={ROW_HEIGHT} gap='xs' wrap='nowrap' c='dimmed'>
              <IconClock size={14} style={{ flexShrink: 0 }} aria-label='Waiting' />
              <Text size='xs' truncate title={`${item.dir}/${item.name}`} style={{ flex: 1, minWidth: 0 }}>{item.name}</Text>
              <Text size='xs' style={{ flexShrink: 0 }}>{formatBytes(item.size)}</Text>
            </Group>
          ))}
        </Box>
      </Box>
    </ScrollArea.Autosize>
  );
}
