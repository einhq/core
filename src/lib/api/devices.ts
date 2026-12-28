/**
 * Devices: what is under `/dev/<device>`, as the device commands answer, the device pages draw and
 * drivers write it.
 *
 * A device is a node of type `device` whose children are its endpoints: a `log` of values or
 * events, a `track` of positions, a `control` that is written to change the device, or a `stream`,
 * live bytes such as a camera's video. A driver (a module's, or core's `tracker`) turns the device's
 * raw input and output into those endpoints.
 */

/** The group whose members see, switch, share, make, name and forget every device under `/dev`. */
export const DEVICES_GROUPNAME = 'devices';

/** A value as an endpoint keeps it and the bus carries it. */
export type DeviceValue = number | string | boolean | null;

/** The node types an endpoint can be. */
export type EndpointType = 'log' | 'track' | 'control' | 'stream';
export const ENDPOINT_TYPES: readonly EndpointType[] = ['log', 'track', 'control', 'stream'];

/**
 * What a control takes:
 *
 * - `bool` — on or off (`on`, `off`, `toggle`, `true`, `false`, `1`, `0`)
 * - `number` — a number, within `min` and `max`, a multiple of `step` from `min`
 * - `enum` — one of `options`
 * - `text` — any line; with `lines`, one or more, one thing each (a screen's `show`: paths)
 * - `color` — a colour, `#rrggbb` (`#ff8000`)
 * - `momentary` — a press with no state: a restart, a doorbell's chime (`press`)
 */
export type ControlSchema =
  | { type: 'bool' }
  | { type: 'number'; min?: number; max?: number; step?: number }
  | { type: 'enum'; options: string[] }
  | { type: 'text'; lines?: true }
  | { type: 'color' }
  | { type: 'momentary' };

/** What an endpoint is about when it is not what the device is for: its own temperature, a setting. */
export type EndpointCategory = 'diagnostic' | 'config';

/** Attrs of a `device` node. */
export type DeviceAttrs = {
  /** What it is called, as the device or a person named it. */
  label: string;
  /** What it is: `phone`, `tracker`, `plug`, `sensor`, `light`, `button`, `car`, `boat`, `gpu`, … */
  class?: string;
  /** The driver that reads and writes it; none for a device whose endpoints are written by hand. */
  driver?: string;
  manufacturer?: string;
  model?: string;
  firmware?: string;
  serial?: string;
  mac?: string;
  /**
   * The EiN app's installation on the phone it is paired with (Android's `ANDROID_ID`, which stays
   * through a reinstall), so the app signing in with a password finds its phone again.
   */
  install?: string;
  /** Its own web page, an http(s) URL, when its driver knows one: a Shelly's, an ESPHome node's, a printer's. */
  url?: string;
  /** Whether it answers, when its driver can tell. */
  online?: boolean;
  /** What a person gave its driver (`device-create --config`, `device-config`); secrets are in `.secret`, never here. */
  config?: Record<string, string>;
};

/**
 * What a `stream` endpoint carries, as its driver knows it: a camera's video, or its pictures.
 * Reading the endpoint gives its bytes from its latest start point on, as its driver writes them,
 * or of pictures one.
 */
export type StreamInfo = {
  /** The media type of its bytes: `video/mp2t`, or an `image/*` for a stream of pictures, a read of which is the latest. */
  mimetype?: string;
  /** The video's codec as the device sends it: `h264`, `h265`, `mjpeg`. */
  codec?: string;
  width?: number;
  height?: number;
  fps?: number;
  /** Whether it carries sound. */
  audio?: boolean;
};

/** Attrs a driver gives an endpoint: a `log`, `track`, `control` or `stream` under a device. */
export type EndpointAttrs = StreamInfo & {
  label?: string;
  unit?: string;
  /** What is measured: `temperature`, `power`, `door`, `motion`. */
  deviceClass?: string;
  category?: EndpointCategory;
  /** A log whose entries are events (a button's presses), not a state. */
  events?: boolean;
  /** Shortest time between two published readings, in seconds. */
  minInterval?: number;
  /** How long a log's or control's entries are kept: `30 day`, `forever` (the log registry's retention). */
  retention?: string;
  /** A control's: what it takes. */
  schema?: ControlSchema;
  /** A control's: the last value someone wrote, which the device has yet to report. */
  requested?: ControlRequest;
  /** False when the driver cannot read its values. */
  supported?: boolean;
  /** Set when the device stopped announcing it; its history stays. */
  retired?: boolean;
};

/** A control's last write: what, when, by whom. */
export type ControlRequest = { value: DeviceValue; at: string; by: string };

/** One fix as a track endpoint keeps it: speed in m/s, course in degrees, how far off it may be (`accuracy`) in metres. */
export type DeviceFix = { lat: number; lng: number; alt?: number; speed?: number; course?: number; accuracy?: number };

/**
 * What a driver's reading is published as, on `dev.<device>.<endpoint>`: who it is from, since a
 * queue hands out a message without the key it came on. A device coming or going is published on
 * `dev.<device>`, with `online` and no endpoint.
 */
export type DeviceMessage = {
  device: string;
  endpoint?: string;
  value?: DeviceValue;
  fix?: DeviceFix;
  unit?: string;
  online?: boolean;
  /** Set for an event endpoint's value: a press, not a state. */
  event?: true;
  /** When it was read (ISO 8601). */
  at: string;
  /** Set when the device replayed its last value, as a broker does after a reconnect. */
  retained?: true;
};

/**
 * A device's or endpoint's name from what a person or a device calls it: lower-case letters,
 * digits and single hyphens, safe as a node's name and as one segment of a routing key.
 */
export const deviceName = (text: string): string =>
  text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

/** The routing key a device's endpoint publishes on, or the device itself without one. */
export const deviceRoutingKey = (device: string, endpoint?: string): string => endpoint ? `dev.${device}.${endpoint}` : `dev.${device}`;

/** An endpoint with its latest value, as `device-show` answers. */
export type EndpointSummary = {
  name: string;
  path: string;
  type: EndpointType;
  label: string;
  unit?: string;
  deviceClass?: string;
  category?: EndpointCategory;
  events?: boolean;
  schema?: ControlSchema;
  requested?: ControlRequest;
  supported: boolean;
  retired: boolean;
  /** Whether the caller may write it: a control's value, or a value appended to a log or track. */
  writable: boolean;
  /** The latest value of a log or control. */
  last?: { value: DeviceValue; at: string };
  /** A track's: how many fixes, and when the latest was. */
  track?: { points: number; firstAt?: string; lastAt?: string };
  /** A stream's: what it is, as its driver last said. */
  stream?: StreamInfo;
  /**
   * A stream's: set when a page can watch it live now, its bytes fragmented MP4 (`video/mp4`, which
   * a browser's MediaSource reads over `GET /file/…`) and its device's driver running to write them.
   */
  live?: boolean;
};

/** A device, as `devices` answers. */
export type DeviceSummary = {
  name: string;
  path: string;
  label: string;
  class?: string;
  driver?: string;
  manufacturer?: string;
  model?: string;
  /**
   * Whether it answers, as its driver tells; a device whose driver cannot tell (a tracker, a
   * webhook) is online while heard from in the last 15 minutes, and neither once it is not.
   */
  online?: boolean;
  endpoints: number;
  /** When the latest of its values arrived. */
  lastAt?: string;
  /**
   * The value a card shows: a temperature, then power, humidity, light or energy, else any reading,
   * else a control; never one about the device itself.
   */
  main?: { endpoint: string; label: string; value: DeviceValue; unit?: string };
  /**
   * Its battery as it last said, from its reading of class `battery` (in percent) and of class
   * `battery_charging`: a phone's, a tracker's, a sensor's.
   */
  battery?: { level: number; charging?: boolean };
  /** Whether it has a track, which a page shows as a map. */
  tracks: boolean;
  /** The stream of pictures a card shows (an `image/*` stream): of a camera's, the one with the fewest pixels. */
  picture?: string;
  /** Whether the caller may write to it: raw input for its driver, such as a path for a screen to show. */
  writable: boolean;
};

/** `device-show`: a device and each of its endpoints. */
export type DeviceInfo = DeviceSummary & {
  firmware?: string;
  serial?: string;
  mac?: string;
  /** Its own web page. */
  url?: string;
  config?: Record<string, string>;
  /** Whether its driver runs now; unset for a device without one. */
  driverRunning?: boolean;
  /** Whether its driver takes raw input, so the device has a key to write with. */
  input: boolean;
  endpointList: EndpointSummary[];
};

/** `device-create`: the device made. */
export type DeviceCreated = { device: string; path: string };

/**
 * `device-config`: what a person gave a device's driver, and what the driver asks for. A secret
 * field is named among `secrets` once it is set, and its value never shown.
 */
export type DeviceConfigAnswer = {
  device: string;
  driver: string;
  /** Whether the driver runs now: only then is it known which fields are secret, and the config changed. */
  running: boolean;
  /** What the driver asks for; empty while it does not run. */
  fields: DriverConfigField[];
  config: Record<string, string>;
  /** The secret fields that are set. */
  secrets: string[];
};

/**
 * `device-key`: whether the device may write to `/file/dev/<device>` without signing in, and the
 * URL it is given.
 */
export type DeviceKeyAnswer = {
  device: string;
  enabled: boolean;
  /** `<origin>/file/dev/<device>?key=<key>`, or its path without `--origin`; absent while turned off. */
  url?: string;
  /**
   * What a QR code says: Traccar Client's configuration link, `org.traccar.client://config?url=<url>&id=<device>`,
   * the URL as its server and the device's name as its device identifier.
   */
  qrText?: string;
  /** The QR code as an SVG document; only with `--origin`. */
  qrSvg?: string;
  /** When the key was made, ISO 8601. */
  createdAt?: string;
};

/**
 * `device-app`: the EiN app's pairing with a phone. The app is paired by scanning `qrText`, which
 * holds a one-time code it trades for a token of its own; the token acts as the account that asked
 * for the code.
 */
export type DeviceAppAnswer = {
  device: string;
  /** Whether an app holds a token for the phone. */
  paired: boolean;
  /** The account the app acts as, and when it was paired, ISO 8601. */
  user?: string;
  pairedAt?: string;
  /** When the token was last used, ISO 8601, and from which address, when known. */
  lastUsedAt?: string;
  lastFrom?: string;
  /** A pairing code waiting for the app: until when it works, ISO 8601. */
  pairingExpiresAt?: string;
  /**
   * Only with `--pair --origin`: what the QR code says, `ein://pair?server=<origin>&device=<device>&code=<code>`.
   * The code is shown this once.
   */
  qrText?: string;
  /** The QR code as an SVG document. */
  qrSvg?: string;
};

/** How `device-history --bucket` sums each interval up. */
export type HistoryAggregate = 'avg' | 'min' | 'max' | 'sum' | 'count' | 'first' | 'last';

/**
 * `device-history`: a log's or control's values, oldest first; with `--bucket`, one per interval,
 * where `at` is the interval's start, `value` its values summed up and `count` how many there were.
 * A track's are its fixes.
 */
export type DeviceHistory = {
  device: string;
  endpoint: string;
  type: EndpointType;
  unit?: string;
  bucket?: { seconds: number; aggregate: HistoryAggregate };
  readings: { at: string; value: DeviceValue; count?: number }[];
  fixes?: ({ at: string } & DeviceFix)[];
};

/**
 * A config field a driver asks for when a person makes a device with it. One that is `secret` (a
 * password, an API key) is kept in the device's `.secret`, which the administrator alone reads, and
 * its driver gets it from there.
 */
export type DriverConfigField = {
  name: string;
  label: string;
  type: 'string' | 'number' | 'url';
  /** Kept in the device's `.secret`, not its attrs. */
  secret?: boolean;
  required?: boolean;
};

/**
 * What a driver answers raw input with (`PUT /file/dev/<device>`): how much it took, a word for the
 * writer, and `reply`, what it says back to a device that talks with it over these writes (a browser
 * display is told what to play next).
 */
export type DriverAnswer = { taken?: number; message?: string; reply?: unknown };

/** What a write to a control answers (`POST /file/dev/<device>/<endpoint>`): the value it took, and the driver's word on it. */
export type ControlAnswer = { value: DeviceValue; message?: string };

/**
 * `stream-page <route>`: a page of EiN as live video, from the command `CFG_PAGE_STREAMER` names
 * (the media service's `page-stream start`). `<path>.mp4` (fragmented MP4, for Cast) and
 * `<path>.ts` (MPEG-TS) are its stream nodes, the caller's to read; anyone with the paths reads
 * `remote` (an MP4 whose header says it lasts a day, which Chrome hands a screen near it) or the live
 * HLS playlist `hls` (which Safari hands an AirPlay screen) or `live` (the endless MP4, for a screen
 * Google's Cast script reaches; absent from a streamer that makes none) without signing in, at whatever address
 * EiN is reached at, until nobody has read it for a while. `id` is the stream's, which
 * `stream-page --press <id> <key>` presses keys in the page by.
 */
export type StreamedPage = { id: string; path: string; remote: string; hls: string; live?: string };

/**
 * A key a page takes from a screen's controls: the key as the media service presses it
 * (`ArrowRight`, `Space`, a letter or a digit), what it does there, and the icon of its button. One
 * that turns something on and off says whether it is `on`, and is a switch.
 */
export type ScreenKey = { key: string; label: string; icon: string; on?: boolean };

/**
 * What a page streamed for a screen says it shows (`stream-page --state`, the page's
 * `globalThis.einScreen.state()`): what to call it, the file it shows and its kind (`photo`,
 * `video`, `audio`, `document`), where that is in a list (`3 of 31`), for a recording or video
 * where it is, in seconds, and whether it is paused, and the keys it takes as they are now, which
 * replace those it was given with where one changes with what it does (a slideshow's Space is Play
 * while it is held). A page says what it has; any part may be left out.
 */
export type ScreenState = {
  title?: string;
  path?: string;
  kind?: string;
  position?: string;
  media?: { time: number; duration: number; paused: boolean };
  keys?: ScreenKey[];
};

/** What a page streamed for a screen is told (`stream-page --message`, its `einScreen.message()`): to move its recording or video to `seek` seconds. */
export type ScreenMessage = { seek: number };

/**
 * `stream-file <path>`: a recording, video or picture made for a screen near the browser by the
 * command `CFG_FILE_STREAMER` names (the devices module's), kept while `stream-file --renew <id>` is
 * run within five minutes of the last time. `url` is a path read without signing in, at whatever
 * address EiN is reached at: the file with a ticket for it alone, or H.264 HLS made while it is read;
 * `type` is its media type. `captions`, when a recording or video has a transcript, is that WebVTT
 * file the same way. A command of a module's own that makes what a screen near the browser plays
 * (`ShowOnTarget.made`) answers the same, and may say where to `start`, in seconds, and what plays
 * by itself when it ends (`next`), in order, as many as there are: the screen is given those it has
 * room for. `subtitle` is a line under the title, such as which episode it is, and `picture` an image
 * file that stands for it where it is controlled. `choices` is a command that answers what may be
 * chosen for it while it plays (`StreamedChoice[]`).
 */
export type StreamedFile = {
  id: string;
  url: string;
  type: string;
  title: string;
  captions?: string;
  subtitle?: string;
  picture?: string;
  choices?: string;
  start?: number;
  next?: StreamedNext[];
};

/** What follows a `StreamedFile` on the screen: the file it is of, and where it is read, as the first is. */
export type StreamedNext = { path: string; url: string; type: string; title: string; captions?: string; subtitle?: string; picture?: string; choices?: string };

/**
 * Something to choose of what a screen plays, such as its subtitles: its `options`, and the `value` of
 * the one chosen. An option's `made` is the command that makes it so (as `ShowOnTarget.made`), which is run with
 * `--at <seconds>` after it, and what it answers is given to the screen in place of what it plays. One that is
 * a text track of what plays already has its name as `track`, empty for none: the screen shows it as it plays
 * on, and `kept` is run instead, which remembers it.
 */
export type StreamedChoice = { label: string; value: string; options: StreamedOption[] };

export type StreamedOption = { value: string; label: string; made: string; track?: string; kept?: string };

/** A driver, as `devices --drivers` answers. */
export type DriverSummary = {
  name: string;
  /** The module that declares it, or `core`. */
  module: string;
  description: string;
  /** Whether it takes raw input written to its devices. */
  input: boolean;
  /** Whether its service has registered it now. */
  running: boolean;
  config: DriverConfigField[];
  devices: number;
};
