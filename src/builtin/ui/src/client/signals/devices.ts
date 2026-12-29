import { signal } from '@preact/signals-react';
import type { DeviceSummary } from '@ein/api';
import { execCommand } from './shell-client.ts';

/** How long a listing is new enough for the next card that asks. */
const KEPT_MS = 30_000;

/** What `devices` says of each device, by its path: what a card of one shows where the page itself has no listing of them. */
export const devicesByPath = signal<ReadonlyMap<string, DeviceSummary>>(new Map());

let askedAt = -Infinity;

/** Reads them all at once, for however many cards ask, unless that was just done. */
export const readDevices = () => {
  const now = Date.now();
  if (now - askedAt < KEPT_MS) return;
  askedAt = now;
  execCommand<DeviceSummary[]>('devices').then(
    (devices) => {
      devicesByPath.value = new Map(devices.map((device) => [device.path, device]));
    },
    () => {
      askedAt = -Infinity;
    },
  );
};
