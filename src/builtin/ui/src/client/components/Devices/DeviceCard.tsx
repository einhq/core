import { Box } from '@mantine/core';
import type { DeviceHistory, DeviceSummary } from '@ein/api';
import { useEffect, useMemo, useState } from 'react';
import { deviceClassLook } from '../../lib/device-classes.ts';
import { readingText } from '../../lib/device-format.ts';
import { shq } from '../../lib/shquote.ts';
import { execCommand } from '../../signals/shell-client.ts';
import { EntityCard } from '../EntityCard/EntityCard.tsx';
import { TablerIcon } from '../Icon/TablerIcon.tsx';

/** A frame of a camera's smallest stream, for its card. A new `at` is a new frame. */
export const devicePicture = (device: DeviceSummary, at: string): string | undefined =>
  device.picture ? `/file/dev/${encodeURIComponent(device.name)}/${encodeURIComponent(device.picture)}?at=${at}` : undefined;

/** What a card says under a device's name: what it is, that it does not answer, and its battery. */
export const deviceFacts = ({ class: name, manufacturer, model, online, battery }: Pick<DeviceSummary, 'class' | 'manufacturer' | 'model' | 'online' | 'battery'>): string =>
  [
    name ? deviceClassLook(name).word : [manufacturer, model].filter(Boolean).join(' ') || deviceClassLook(name).word,
    online === false && 'offline',
    battery && `battery ${readingText(battery.level, '%')}${battery.charging ? ', charging' : ''}`,
  ].filter(Boolean).join(', ');

export type DeviceCardProps = {
  device: DeviceSummary;
  /** When the listing was read: a camera's card asks for a new frame each time. */
  readAt: string;
};

/** A device's card: a camera's picture, any other's main value with the last day of it, and whether it answers. */
export function DeviceCard({ device, readAt }: DeviceCardProps) {
  return (
    <EntityCard
      title={device.label}
      kind='device'
      href={`/devices/${encodeURIComponent(device.name)}`}
      coverUrl={devicePicture(device, readAt)}
      coverArt={device.main && <DeviceReading device={device} />}
      corner={<DeviceOnline online={device.online} />}
      description={deviceFacts(device)}
    />
  );
}

/** A dot for a device that answers or does not; none for one that nobody can tell of. */
export function DeviceOnline({ online }: { online: boolean | undefined }) {
  if (online === undefined) return null;
  const word = online ? 'Online' : 'Offline';
  return <Box className='mrx-device-online' data-online={online || undefined} role='img' aria-label={word} title={word} />;
}

/** What stands for a device in place of a picture: its main value, what that is, and the last day of it along the foot. */
export function DeviceReading({ device }: { device: DeviceSummary }) {
  const main = device.main;
  const day = useDay(typeof main?.value === 'number' ? `${device.name}/${main.endpoint}` : undefined);
  const line = useMemo(() => day && lineOf(day), [day]);
  if (!main) return null;
  return (
    <Box className='mrx-device-reading'>
      <TablerIcon name={deviceClassLook(device.class).icon} size={22} />
      <Box className='mrx-device-value'>
        {readingText(main.value)}
        {main.unit && <small>{main.unit}</small>}
      </Box>
      <Box className='mrx-device-label'>{main.label}</Box>
      {line && (
        <svg viewBox='0 0 100 40' preserveAspectRatio='none' aria-hidden>
          <polygon points={`${line.from},40 ${line.points} ${line.to},40`} fill='currentColor' opacity={0.16} />
          <polyline points={line.points} fill='none' stroke='currentColor' strokeWidth={1.5} strokeLinejoin='round' vectorEffect='non-scaling-stroke' />
        </svg>
      )}
    </Box>
  );
}

type Point = { at: number; value: number };

/** How long a day of values is drawn before it is read again. */
const DAY_KEPT_MS = 10 * 60_000;
/** A line of fewer points says nothing. */
const FEWEST = 6;

/** The days read, each once for all the cards that draw it: a device stands on several shelves, and on one more than once. */
const days = new Map<string, { readAt: number; points: Promise<Point[]> }>();

const dayOf = (endpoint: string): Promise<Point[]> => {
  const known = days.get(endpoint);
  if (known && Date.now() - known.readAt < DAY_KEPT_MS) return known.points;
  const points = execCommand<DeviceHistory>(`device-history ${shq(endpoint)} --since 24h --bucket 30m`)
    .then(({ readings }) => readings.flatMap(({ at, value }) => typeof value === 'number' ? [{ at: Date.parse(at), value }] : []));
  days.set(endpoint, { readAt: Date.now(), points });
  points.catch(() => days.delete(endpoint));
  return points;
};

/** The last day of a numeric value, half an hour to a point. */
function useDay(endpoint: string | undefined): Point[] | undefined {
  const [day, setDay] = useState<{ endpoint: string; points: Point[] }>();
  useEffect(() => {
    if (!endpoint) return;
    let live = true;
    dayOf(endpoint).then((points) => live && setDay({ endpoint, points }), () => {});
    return () => {
      live = false;
    };
  }, [endpoint]);
  return day?.endpoint === endpoint ? day?.points : undefined;
}

/**
 * The points of a line in a box of 100 by 40. It stands on zero, where a height says how much; a
 * value that never comes near zero, a room's temperature, on its own lowest, where its changes show.
 */
function lineOf(day: Point[]): { points: string; from: string; to: string } | undefined {
  if (day.length < FEWEST) return undefined;
  const values = day.map(({ value }) => value);
  const [low, high] = [Math.min(...values), Math.max(...values)];
  const floor = low > high / 2 ? low - (high - low) / 2 : Math.min(0, low);
  const [first, last] = [day[0].at, day.at(-1)!.at];
  const x = (at: number) => ((at - first) / (last - first) * 100).toFixed(1);
  const y = (value: number) => (38 - (value - floor) / (high - floor || 1) * 34).toFixed(1);
  return { points: day.map(({ at, value }) => `${x(at)},${y(value)}`).join(' '), from: x(first), to: x(last) };
}
