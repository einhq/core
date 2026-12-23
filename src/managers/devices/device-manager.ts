/**
 * Core's devices: the drivers modules register, what is written to a device or a control handed to
 * its driver, and the writes drivers make to devices and their endpoints.
 *
 * A device is `/dev/<device>`, its endpoints the `log`, `track`, `control` and `stream` nodes under
 * it. What a driver reads from a device it appends through `append`, which keeps it on the endpoint
 * (through the VFS, so a track's change reaches those who follow it) and publishes it on
 * `dev.<device>.<endpoint>`, for queues and rules; a stream it writes itself, as its writer. The VFS
 * gives writes to devices and controls to `input` and `command` here (`DeviceSink`). The HTTP server
 * asks a stream's driver for a `frame` of it. What a person gave a driver that is secret is the
 * device's `.secret` file, a JSON object only the administrator reads. A driver whose
 * device fetches a file itself gives it a file ticket (`file-tickets.ts`), which the HTTP server
 * checks here. A page the media service renders for a screen is signed in with a page ticket
 * (`page-tickets.ts`), and the stream it makes of it served to the device at an unguessable path
 * (`live-streams.ts`); the HTTP server takes both here too.
 */

import { basename, dirname, join } from '@std/path';
import { ADMIN_ACCESS, ADMIN_GID, DEVICES_GROUPNAME, GUEST_ACCESS } from '../../lib/access/constants.ts';
import type { Access } from '../../lib/access/types.ts';
import {
  type ControlAnswer,
  type DeviceAttrs,
  type DeviceFix,
  type DeviceMessage,
  deviceRoutingKey,
  type DeviceValue,
  type EndpointAttrs,
  type EndpointType,
} from '../../lib/api/devices.ts';
import { createLogger } from '../logger/mod.ts';
import { groupGid } from '../../lib/auth/member-gids.ts';
import { screenAccess } from '../../lib/auth/screen-access.ts';
import { readTail } from '../../lib/metrics/read.ts';
import { DEV_PATH, DEV_RESERVED_NAMES, DEVICE_SECRET_NAME, devicePath, USERS_PATH } from '../../lib/paths.ts';
import { endAppSessions } from './app-tokens.ts';
import { readTrackerRequest, type TrackerStatus } from '../../lib/track/tracker-protocols.ts';
import { LogHandle } from '../../registries/log/log-handle.ts';
import { TrackHandle } from '../../registries/track/track-handle.ts';
import { assertAccess } from '../../vfs/assert-access.ts';
import { isAdmin, withoutShowAs } from '../../lib/access/verify-access.ts';
import { NodeNotFoundError } from '../../vfs/errors.ts';
import type { NodeVFS } from '../../vfs/node-vfs.ts';
import type { DeviceSink } from '../../vfs/types.ts';
import { type ControlAttrs, type DeviceNodeAttrs, NODE_TYPE_CONTROL, NODE_TYPE_DEVICE } from '../../vfs/types/device.ts';
import { NODE_TYPE_STREAM } from '../../vfs/types/stream.ts';
import { NODE_TYPE_FILE } from '../../vfs/types/file.ts';
import { NODE_TYPE_LOG } from '../../vfs/types/log.ts';
import { isUserNode } from '../../vfs/types/user.ts';
import type { RouterManagerIf } from '../router/mod.ts';
import { ControlValueError, parseControlValue } from './control-value.ts';
import { FileTickets } from './file-tickets.ts';
import { LiveStreams } from './live-streams.ts';
import { type PageTicket, PageTickets } from './page-tickets.ts';
import { decide, type Published } from './throttle.ts';
import type { AppendOptions, Driver, DriverAnswer, LiveFormat, LiveOpen, LiveServed, ModuleDevices, ServedFile, ServedFiles } from './types.ts';
import { webhookDriver } from './webhook.ts';
import { HOST_DRIVER, hostDriver } from './host.ts';

const logger = createLogger('devices');

/**
 * How long a control's write waits for its driver before it is answered that the device did not: a
 * Cast screen given something to show starts its player first, which takes 10 s or more.
 */
const WRITE_TIMEOUT_MS = 45_000;

/** A device's or endpoint's name: lower-case letters, digits and dashes, as a slug is. */
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/**
 * A stream's name, which may also have an extension saying what its bytes are (`main.ts`): a stream
 * is published on no routing key, which a dot would split.
 */
const STREAM_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,62}(\.[a-z0-9]{1,8})?$/;

/** A write to a device that cannot be done as asked: no driver, one not running, a value refused. */
export class DeviceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeviceError';
  }
}

/** Whether `name` may be a device's: a slug, and none of core's own nodes in `/dev`. */
export const isDeviceName = (name: string): boolean => NAME_RE.test(name) && !DEV_RESERVED_NAMES.includes(name);

/**
 * Whether `route` is a path of this server, wherever a browser sent to it lands: it keeps the
 * origin when resolved against one, and has no backslash, which browsers read as a slash, nor a
 * control character.
 */
const isOwnPath = (route: string): boolean => {
  if (!route.startsWith('/') || /[\\\p{Cc}]/u.test(route)) return false;
  const base = 'http://this.invalid';
  try {
    return new URL(route, base).origin === base;
  } catch {
    return false;
  }
};

/** That `name` is a `what`'s name; with `extension`, one a stream may have. */
const assertName = (what: string, name: string, extension = false): void => {
  if (!(extension ? STREAM_NAME_RE : NAME_RE).test(name)) {
    throw new DeviceError(`${what} '${name}' is not a name: lower-case letters, digits, - and _${extension ? ', and an extension' : ''}`);
  }
  if (what === 'device' && DEV_RESERVED_NAMES.includes(name)) throw new DeviceError(`'${name}' is core's own in ${DEV_PATH}, not a device's name`);
};

const isFix = (value: unknown): value is DeviceFix =>
  typeof value === 'object' && value !== null && typeof (value as DeviceFix).lat === 'number' && typeof (value as DeviceFix).lng === 'number';

/** The attrs of `wanted` that `current` does not already have, or undefined when it has them all. */
const changedAttrs = (current: Record<string, unknown>, wanted: Record<string, unknown>): Record<string, unknown> | undefined => {
  const changed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(wanted)) {
    if (value === undefined) continue;
    if (JSON.stringify(current[key]) !== JSON.stringify(value)) changed[key] = value;
  }
  return Object.keys(changed).length > 0 ? changed : undefined;
};

type Endpoint = { path: string; type: EndpointType; attrs: EndpointAttrs; readAt: number };

/** How long an endpoint's attrs are taken as read: a changed `minInterval` counts from then on. */
const ENDPOINT_TTL_MS = 60_000;

/** Where a page ticket signs a browser in: `/__page/<ticket>`. */
const PAGE_PREFIX = '/__page/';

type Pending = { timer: ReturnType<typeof setTimeout>; value: DeviceValue; at: Date; retained?: boolean; access: Access };

export class DeviceManager implements DeviceSink, ModuleDevices {
  private readonly drivers = new Map<string, Driver>();
  private readonly endpoints = new Map<string, Endpoint>();
  private readonly published = new Map<string, Published>();
  private readonly pending = new Map<string, Pending>();
  private readonly names = new Map<number, string>();
  private readonly tickets = new FileTickets();
  private readonly pageTickets = new PageTickets();
  private readonly liveStreams = new LiveStreams();

  constructor(private readonly sys: { vfs: NodeVFS; routerManager: RouterManagerIf }) {
    this.registerDriver('tracker', trackerDriver(this));
    this.registerDriver('webhook', webhookDriver(this));
    this.registerDriver(HOST_DRIVER, hostDriver);
  }

  /** Stop what waits to be published. */
  dispose(): void {
    for (const pending of this.pending.values()) clearTimeout(pending.timer);
    this.pending.clear();
  }

  // ===== Drivers =====

  registerDriver(name: string, driver: Driver): () => void {
    assertName('driver', name);
    this.drivers.set(name, driver);
    return () => {
      if (this.drivers.get(name) === driver) this.drivers.delete(name);
    };
  }

  /** The driver registered as `name`, while its service runs. */
  driver(name: string): Driver | undefined {
    return this.drivers.get(name);
  }

  /** The names of the drivers registered now, core's included. */
  driverNames(): string[] {
    return [...this.drivers.keys()].sort();
  }

  // ===== What is written to devices and controls =====

  // What is written to a device or a control operates it, as its writer's account may: an access
  // showing things as a group (`Access.showAs`) is judged as that account, and its driver is handed
  // the access as it is, so what the device is given to show is read as the group sees it.

  /**
   * `raw` written to the device at `path` as `access`, read by its driver. What its device's key wrote
   * says so with `byDevice`: the key grants the write alone, so the driver is handed the guest's
   * access, which reads only what anyone reads without signing in.
   */
  async input(access: Access, path: string, raw: { bytes: Uint8Array; contentType?: string; query?: string; by?: string; byDevice?: boolean }): Promise<DriverAnswer> {
    const own = withoutShowAs(access);
    const node = await this.sys.vfs.get<DeviceNodeAttrs>(own, path);
    if (node.type !== NODE_TYPE_DEVICE || dirname(path) !== DEV_PATH) throw new DeviceError(`${path}: not a device`);
    assertAccess(own, node, 'w');
    const device = basename(path);
    const name = node.attrs.driver;
    if (!name) throw new DeviceError(`${device} has no driver to read what is written to it: write to its endpoints`);
    const driver = this.drivers.get(name);
    if (!driver) throw new DeviceError(`${device}'s driver ${name} is not running`);
    if (!driver.input) throw new DeviceError(`${device}'s driver ${name} takes nothing written to the device`);
    const by = raw.by ?? await this.nameOf(access.uid);
    try {
      return await driver.input({
        device,
        path,
        attrs: node.attrs,
        bytes: raw.bytes,
        contentType: raw.contentType,
        query: raw.query,
        by,
        access: raw.byDevice ? GUEST_ACCESS : access,
      }) ?? {};
    } catch (error) {
      throw error instanceof DeviceError ? error : new DeviceError(`${device}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async command(access: Access, path: string, text: string): Promise<ControlAnswer> {
    const own = withoutShowAs(access);
    const node = await this.sys.vfs.get<ControlAttrs>(own, path);
    if (node.type !== NODE_TYPE_CONTROL) throw new DeviceError(`${path}: not a control`);
    assertAccess(own, node, 'w');
    const devicePathOf = dirname(path);
    const deviceNode = await this.sys.vfs.get<DeviceNodeAttrs>(ADMIN_ACCESS, devicePathOf);
    if (deviceNode.type !== NODE_TYPE_DEVICE) throw new DeviceError(`${path}: not under a device`);
    const device = basename(devicePathOf);
    const endpoint = basename(path);

    const current = (await readTail<{ value?: DeviceValue }>(this.sys.vfs, ADMIN_ACCESS, path, 1))[0]?.value?.value;
    let value: DeviceValue;
    try {
      value = parseControlValue(node.attrs.schema ?? { type: 'text' }, text, current);
    } catch (error) {
      if (error instanceof ControlValueError) throw new DeviceError(`${device}/${endpoint} ${error.message}`);
      throw error;
    }

    const name = deviceNode.attrs.driver;
    const driver = name ? this.drivers.get(name) : undefined;
    if (!name) throw new DeviceError(`${device} has no driver to send ${endpoint} to`);
    if (!driver?.write) throw new DeviceError(`${device}'s driver ${name} is not running`);

    const by = await this.nameOf(access.uid);
    // The request is the control's attr, written as the writer: the audit's record of who switched what.
    // A state's is written before the driver runs, since the device may report the new state before
    // the driver returns, and the one before it is put back when the driver refuses it (a path a
    // screen is not given, say), as nothing is then on its way to the device; a press has no state
    // to wait for, so it is written once the driver took it.
    const request = async () => await this.sys.vfs.update(own, path, { attrs: { requested: { value, at: new Date().toISOString(), by } } });
    const momentary = node.attrs.schema?.type === 'momentary';
    if (!momentary) await request();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let said: { message?: string } | void;
    try {
      said = await Promise.race([
        driver.write({ device, endpoint, path, attrs: deviceNode.attrs, endpointAttrs: node.attrs, value, by, access }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new DeviceError(`${device} did not answer within ${WRITE_TIMEOUT_MS / 1000} s`));
          }, WRITE_TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      if (!momentary && !timedOut) await this.sys.vfs.update(own, path, { attrs: { requested: node.attrs.requested ?? null } }).catch(() => {});
      throw error instanceof DeviceError ? error : new DeviceError(`${device}/${endpoint}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      clearTimeout(timer);
    }
    if (momentary) await request();
    return said?.message ? { value, message: said.message } : { value };
  }

  /**
   * What is written to a device's track (`cat ride.gpx > /dev/old-etrex/position`, a phone posting to
   * `/file/dev/<phone>/position`): its fixes, in any form a tracker sends, appended, and what it
   * says of itself (its battery) kept on endpoints of their own.
   */
  async fixes(access: Access, path: string, raw: { bytes: Uint8Array; contentType?: string; query?: string }): Promise<{ appended: number; skipped: number }> {
    const node = await this.sys.vfs.get(access, path);
    const devicePathOf = dirname(path);
    if (node.type !== 'track' || dirname(devicePathOf) !== DEV_PATH) throw new DeviceError(`${path}: not a device's track`);
    assertAccess(access, node, 'w');
    const device = basename(devicePathOf);
    const fixes = readTrackerRequest(new URL(`http://device/?${raw.query ?? ''}`), raw.contentType ?? '', new TextDecoder().decode(raw.bytes));
    if ('error' in fixes) throw new DeviceError(`${device}/${basename(path)}: ${fixes.error}`);
    if (fixes.status) await trackerStatus(this, device, fixes.status);
    const appended = fixes.points.length ? await this.appendFixes(ADMIN_ACCESS, device, basename(path), fixes.points) : 0;
    return { appended, skipped: fixes.points.length - appended };
  }

  // ===== Tickets for a device to read a file with =====

  async fileTicket(access: Access, path: string): Promise<string> {
    // Whoever holds the ticket reads the file, so it is never the administrator's.
    const screen = screenAccess(access);
    if (!screen) throw new DeviceError(`${path}: a file is never given to a device as the administrator; give it as a member`);
    const node = await this.sys.vfs.get(screen, path);
    if (node.type !== NODE_TYPE_FILE && node.type !== NODE_TYPE_STREAM) throw new DeviceError(`${path}: not a file or a stream`);
    assertAccess(screen, node, 'r');
    return this.tickets.issue(path, screen);
  }

  renewFileTicket(ticket: string): boolean {
    return this.tickets.renew(ticket);
  }

  dropFileTicket(ticket: string): void {
    this.tickets.drop(ticket);
  }

  /** The access a file ticket reads `path` with; undefined when it has run out or names another path. */
  fileTicketAccess(ticket: string, path: string): Access | undefined {
    return this.tickets.access(ticket, path);
  }

  // ===== Pages rendered for a screen, and live streams for a device =====

  pageSignIn(access: Access, route: string): string {
    if (!isOwnPath(route)) throw new DeviceError(`${route}: a page is a path of this server`);
    // Whoever opens the page reads what its access reads, so it is never the administrator's.
    const screen = screenAccess(access);
    if (!screen) throw new DeviceError(`${route}: a page is never shown as the administrator; show it as a member`);
    return `${PAGE_PREFIX}${this.pageTickets.issue(screen, route)}`;
  }

  /** What a page ticket opens, once; undefined when it has run out or was taken. */
  takePageTicket(ticket: string): PageTicket | undefined {
    return this.pageTickets.take(ticket);
  }

  /**
   * The taken page ticket `ticket` signed a browser in with the session at `session`, which its page's
   * end removes; false, and the session removed now, when the page ended first.
   */
  async pageOpened(ticket: string, session: string): Promise<boolean> {
    if (this.pageTickets.opened(ticket, session)) return true;
    await this.removeSession(session);
    return false;
  }

  async endPageSignIn(path: string): Promise<void> {
    if (!path.startsWith(PAGE_PREFIX)) return;
    const session = this.pageTickets.end(path.slice(PAGE_PREFIX.length));
    if (session) await this.removeSession(session);
  }

  /** The session at `path` removed, which closes the sockets that use it; one already gone is left. */
  private async removeSession(path: string): Promise<void> {
    await this.sys.vfs.unlink(ADMIN_ACCESS, path, dirname(path), { recursive: true, readlink: true }).catch((error) => {
      if (!(error instanceof NodeNotFoundError)) throw error;
    });
  }

  serveLive(open: LiveOpen): LiveServed {
    const id = this.liveStreams.serve(open);
    return { path: `/live/${id}`, end: () => this.liveStreams.end(id) };
  }

  serveFiles(get: ServedFiles): LiveServed {
    const id = this.liveStreams.serveFiles(get);
    return { path: `/live/${id}`, end: () => this.liveStreams.end(id) };
  }

  /** The file `name` of the set `id`; undefined when none is served there. */
  async liveFile(id: string, name: string): Promise<ServedFile | undefined> {
    return await this.liveStreams.file(id, name);
  }

  /** One reader's bytes of the live stream `id`; undefined when none is served there. */
  async openLive(id: string, format: LiveFormat): Promise<ReadableStream<Uint8Array> | undefined> {
    return await this.liveStreams.open(id, format);
  }

  // ===== What drivers write =====

  async ensureDevice(access: Access, name: string, attrs: Partial<DeviceAttrs>): Promise<string> {
    assertName('device', name);
    const path = devicePath(name);
    const existing = await this.sys.vfs.get<DeviceNodeAttrs>(access, path).catch((error) => {
      if (error instanceof NodeNotFoundError) return undefined;
      throw error;
    });
    if (existing) {
      if (existing.type !== NODE_TYPE_DEVICE) throw new DeviceError(`${path} is a ${existing.type}, not a device`);
      const { label: _label, ...rest } = attrs;
      const changed = changedAttrs(existing.attrs, rest);
      if (changed) await this.sys.vfs.update(access, path, { attrs: changed });
      return path;
    }
    // A device is the administrator's and the devices group's, who read, switch and share it; anyone
    // else reads it only once it is shared with them, which its endpoints then are too.
    await this.sys.vfs.create<DeviceNodeAttrs>(access, NODE_TYPE_DEVICE, DEV_PATH, name, {
      attrs: { ...attrs, label: attrs.label || name },
      props: { mode: 0o770, gid: await groupGid(this.sys.vfs, DEVICES_GROUPNAME) ?? ADMIN_GID },
    });
    return path;
  }

  async ensureEndpoint(access: Access, device: string, name: string, type: EndpointType, attrs: EndpointAttrs, mode?: number): Promise<string> {
    assertName('endpoint', name, type === 'stream');
    const parent = devicePath(device);
    const path = join(parent, name);
    const existing = await this.sys.vfs.get(access, path).catch((error) => {
      if (error instanceof NodeNotFoundError) return undefined;
      throw error;
    });
    if (existing) {
      if (existing.type !== type) throw new DeviceError(`${path} is a ${existing.type}, not a ${type}: remove it first`);
      const { label: _label, ...rest } = attrs;
      const changed = changedAttrs(existing.attrs, rest);
      if (changed) await this.sys.vfs.update(access, path, { attrs: changed });
      this.endpoints.set(`${device}/${name}`, { path, type, attrs: { ...existing.attrs, ...rest } as EndpointAttrs, readAt: Date.now() });
      return path;
    }
    // An endpoint is its device's owner's and group's, and takes the device's access list with it, so
    // whoever the device is shared with reads what it reports from then on too. The group reads it
    // and writes it: switches a control, adds to a log, shares it. A stream the group only reads: its
    // driver is its writer. A track is also passed through, for what archive keeps under it (its
    // homes, its trips). Only the administrator gives a node to another, which a driver's service is.
    // A log's or control's entries are `{ value }`, a bare one written by hand too.
    const owner = (await this.sys.vfs.get(ADMIN_ACCESS, parent)).props;
    await this.sys.vfs.create(access, type, parent, name, {
      attrs: { ...attrs, ...(type === 'track' || type === 'stream' ? {} : { valueField: 'value' }) },
      props: {
        mode: mode ?? (type === 'track' ? 0o770 : type === 'stream' ? 0o640 : 0o660),
        ...(isAdmin(access) && owner.uid !== access.uid ? { uid: owner.uid } : {}),
      },
    });
    this.endpoints.set(`${device}/${name}`, { path, type, attrs, readAt: Date.now() });
    return path;
  }

  async removeEndpoint(access: Access, device: string, endpoint: string): Promise<void> {
    assertName('endpoint', endpoint, true);
    const key = `${device}/${endpoint}`;
    await this.sys.vfs.unlink(access, join(devicePath(device), endpoint), devicePath(device), { recursive: true });
    this.endpoints.delete(key);
    this.published.delete(key);
    this.dropPending(key);
  }

  async append(access: Access, device: string, endpoint: string, value: DeviceValue | DeviceFix, opts: AppendOptions = {}): Promise<boolean> {
    const ep = await this.endpointOf(access, device, endpoint);
    if (ep.type === 'stream') throw new DeviceError(`${device}/${endpoint} is a stream, which its writer writes and nothing keeps`);
    const at = opts.at ?? new Date();
    if (ep.type === 'track') {
      if (!isFix(value)) throw new DeviceError(`${device}/${endpoint} is a track: it takes a fix`);
      return await this.appendFixes(access, device, endpoint, [{ ...value, ts: at.toISOString() }]) > 0;
    }
    if (isFix(value)) throw new DeviceError(`${device}/${endpoint} is a ${ep.type}: a fix goes to a track`);

    const key = `${device}/${endpoint}`;
    // A button's presses are each an event, the same one twice included.
    if (ep.attrs.events) {
      await this.take(access, device, endpoint, ep, value, at, opts.retained);
      return true;
    }
    const decision = decide(await this.lastOf(key, ep), value, at.getTime(), (ep.attrs.minInterval ?? 0) * 1000);
    if (decision.publish === 'no') {
      this.dropPending(key);
      return false;
    }
    if (decision.publish === 'later') {
      this.dropPending(key);
      const timer = setTimeout(() => {
        const pending = this.pending.get(key);
        this.pending.delete(key);
        if (!pending) return;
        this.take(pending.access, device, endpoint, ep, pending.value, pending.at, pending.retained).catch((error) =>
          logger.warn('a reading held back could not be appended', { device, endpoint, error: String(error) })
        );
      }, Math.max(0, decision.at - Date.now()));
      this.pending.set(key, { timer, value, at, retained: opts.retained, access });
      return false;
    }
    this.dropPending(key);
    await this.take(access, device, endpoint, ep, value, at, opts.retained);
    return true;
  }

  async appendFixes(access: Access, device: string, endpoint: string, fixes: ({ ts?: string } & DeviceFix)[]): Promise<number> {
    const ep = await this.endpointOf(access, device, endpoint);
    if (ep.type !== 'track') throw new DeviceError(`${device}/${endpoint} is a ${ep.type}, not a track`);
    if (fixes.length === 0) return 0;
    const handle = await this.sys.vfs.open(access, ep.path, { mode: 'a' });
    let taken: number;
    try {
      if (!(handle instanceof TrackHandle)) throw new DeviceError(`${ep.path}: not a track`);
      taken = await handle.appendPoints(fixes);
    } finally {
      await handle.close();
    }
    // The newest is what a live map wants; a file's thousands are not each news.
    const newest = fixes.reduce((a, b) => (a.ts ?? '') >= (b.ts ?? '') ? a : b);
    const { ts, ...fix } = newest;
    this.publish(device, endpoint, { device, endpoint, fix, at: ts ?? new Date().toISOString() });
    return taken;
  }

  async online(access: Access, device: string, up: boolean): Promise<void> {
    const path = devicePath(device);
    const node = await this.sys.vfs.get<DeviceNodeAttrs>(access, path);
    if (node.attrs.online === up) return;
    await this.sys.vfs.update(access, path, { attrs: { online: up } });
    this.publish(device, undefined, { device, online: up, at: new Date().toISOString() });
  }

  async forget(access: Access, device: string): Promise<void> {
    assertName('device', device);
    const node = await this.sys.vfs.get<DeviceNodeAttrs>(access, devicePath(device));
    const driver = node.attrs.driver ? this.drivers.get(node.attrs.driver) : undefined;
    // First, so a driver that would find it again (a broker's retained announcement) lets it go.
    await driver?.forget?.(device);
    await this.sys.vfs.unlink(access, devicePath(device), DEV_PATH, { recursive: true });
    await endAppSessions(this.sys.vfs, device);
    for (const key of [...this.endpoints.keys(), ...this.published.keys(), ...this.pending.keys()]) {
      if (!key.startsWith(`${device}/`)) continue;
      this.endpoints.delete(key);
      this.published.delete(key);
      this.dropPending(key);
    }
  }

  async secret(access: Access, device: string): Promise<Record<string, string>> {
    if (!isAdmin(access)) throw new DeviceError(`only the administrator reads ${device}'s secrets`);
    const path = join(devicePath(device), DEVICE_SECRET_NAME);
    if (!await this.sys.vfs.exists(ADMIN_ACCESS, path)) return {};
    const handle = await this.sys.vfs.open(ADMIN_ACCESS, path, { mode: 'r' });
    try {
      const parsed = JSON.parse(await new Response(handle.readable).text() || '{}');
      return typeof parsed === 'object' && parsed !== null ? Object.fromEntries(Object.entries(parsed).map(([key, value]) => [key, String(value)])) : {};
    } finally {
      await handle.close();
    }
  }

  /** Keep `values` as the device's secrets, in place of those it had: the administrator's alone. */
  async setSecret(device: string, values: Record<string, string>): Promise<void> {
    await this.sys.vfs.ensure(ADMIN_ACCESS, NODE_TYPE_FILE, devicePath(device), DEVICE_SECRET_NAME, { props: { mode: 0o600 } });
    await this.sys.vfs.rewrite(ADMIN_ACCESS, join(devicePath(device), DEVICE_SECRET_NAME), () => JSON.stringify(values));
  }

  // ===== Within =====

  private async endpointOf(access: Access, device: string, endpoint: string): Promise<Endpoint> {
    const key = `${device}/${endpoint}`;
    const known = this.endpoints.get(key);
    if (known && Date.now() - known.readAt < ENDPOINT_TTL_MS) return known;
    const path = join(devicePath(device), endpoint);
    const node = await this.sys.vfs.get(access, path);
    if (node.type !== NODE_TYPE_LOG && node.type !== 'track' && node.type !== NODE_TYPE_CONTROL && node.type !== NODE_TYPE_STREAM) {
      throw new DeviceError(`${path} is a ${node.type}, not an endpoint`);
    }
    const ep: Endpoint = { path, type: node.type as EndpointType, attrs: node.attrs as EndpointAttrs, readAt: Date.now() };
    this.endpoints.set(key, ep);
    return ep;
  }

  /** The value last published for an endpoint, read from its log the first time it is asked for. */
  private async lastOf(key: string, ep: Endpoint): Promise<Published | undefined> {
    if (this.published.has(key)) return this.published.get(key);
    const last = (await readTail<{ value?: DeviceValue }>(this.sys.vfs, ADMIN_ACCESS, ep.path, 1))[0];
    if (last && last.value && 'value' in last.value) this.published.set(key, { value: last.value.value ?? null, at: last.at });
    return this.published.get(key);
  }

  private dropPending(key: string): void {
    const pending = this.pending.get(key);
    if (pending) clearTimeout(pending.timer);
    this.pending.delete(key);
  }

  private async take(access: Access, device: string, endpoint: string, ep: Endpoint, value: DeviceValue, at: Date, retained?: boolean): Promise<void> {
    const handle = await this.sys.vfs.open(access, ep.path, { mode: 'a' });
    try {
      if (!(handle instanceof LogHandle)) throw new DeviceError(`${ep.path}: not a log`);
      await handle.appendAt({ value }, at);
    } finally {
      await handle.close();
    }
    this.published.set(`${device}/${endpoint}`, { value, at: at.getTime() });
    this.publish(device, endpoint, {
      device,
      endpoint,
      value,
      ...(ep.attrs.unit ? { unit: ep.attrs.unit } : {}),
      ...(ep.attrs.events ? { event: true as const } : {}),
      at: at.toISOString(),
      ...(retained ? { retained: true as const } : {}),
    });
  }

  private publish(device: string, endpoint: string | undefined, message: DeviceMessage): void {
    this.sys.routerManager.publish(deviceRoutingKey(device, endpoint), message);
  }

  /** An account's name for its uid, as `ls` shows it; the uid itself for one with none. */
  private async nameOf(uid: number): Promise<string> {
    const known = this.names.get(uid);
    if (known) return known;
    for (const entry of await this.sys.vfs.children(ADMIN_ACCESS, USERS_PATH)) {
      if (isUserNode(entry.node)) this.names.set(entry.node.attrs.uid, entry.name);
    }
    return this.names.get(uid) ?? String(uid);
  }
}

/**
 * The logs a tracker's own state goes to, each made the first time a protocol carries it: its
 * battery and whether it charges, which are about the device itself, and what it is doing, as its
 * phone's motion sensors tell. A battery's charge is kept at most every five minutes.
 */
const TRACKER_STATUS: { [K in Exclude<keyof TrackerStatus, 'ts'>]: { endpoint: string; attrs: EndpointAttrs } } = {
  battery: { endpoint: 'battery', attrs: { label: 'Battery', unit: '%', deviceClass: 'battery', category: 'diagnostic', minInterval: 300 } },
  charging: { endpoint: 'charging', attrs: { label: 'Charging', deviceClass: 'battery_charging', category: 'diagnostic' } },
  activity: { endpoint: 'activity', attrs: { label: 'Activity', deviceClass: 'activity' } },
};

/**
 * Core's own driver: a phone, a GPS tracker or logger, posting or uploaded. It gives the device its
 * `position` track, which takes whatever a tracker writes (`fixes`): Traccar Client's JSON,
 * OsmAnd's query, a GPRMC sentence, a GPX file, EiN's own fixes. What the device says of itself
 * goes to its `battery`, `charging` and `activity` logs.
 */
const trackerDriver = (devices: DeviceManager): Driver => ({
  description: 'A phone, GPS tracker or logger: its position, posted as it goes or as GPX files, and its battery',
  async setup(device) {
    await devices.ensureEndpoint(ADMIN_ACCESS, device, 'position', 'track', { label: 'Position' });
  },
});

/** What a tracker said of itself, appended to its logs at the time it said it. */
const trackerStatus = async (devices: DeviceManager, device: string, status: TrackerStatus): Promise<void> => {
  const at = status.ts ? new Date(status.ts) : undefined;
  for (const [key, { endpoint, attrs }] of Object.entries(TRACKER_STATUS)) {
    const value = status[key as keyof typeof TRACKER_STATUS];
    if (value === undefined) continue;
    await devices.ensureEndpoint(ADMIN_ACCESS, device, endpoint, 'log', attrs);
    await devices.append(ADMIN_ACCESS, device, endpoint, value, { at });
  }
};
