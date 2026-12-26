import { DEV_PATH } from '../paths.ts';
import type { NodeTypeDoc } from './types.ts';

/**
 * The node types core defines (`src/vfs/types/`), described for a reader of the archive rather
 * than for its code. Modules describe their own (`album`, `person`, …) in `mod.json`. A `root` and
 * `searchable` mean here what they mean there: an `@` completes the type, the Search page finds it.
 */
export const CORE_NODE_TYPES: NodeTypeDoc[] = [
  {
    type: 'directory',
    label: 'Directory',
    category: 'structure',
    description: 'A folder that holds other nodes. The archive roots — albums, people, locations, devices and labels — are directories.',
  },
  {
    type: 'file',
    label: 'File',
    category: 'content',
    description:
      'Stored bytes with a name, a mimetype, a size and a checksum: a photo, a video, a document, an event text. Media files carry what was read from them (capture time, orientation, faces) and hold their derived pieces — thumbnails, captions, EXIF — as children.',
  },
  {
    type: 'softlink',
    label: 'Softlink',
    category: 'structure',
    description:
      'A pointer to another node by path, followed transparently. Album covers, pictures added to an album, labels and the relations between people and locations are all softlinks.',
  },
  {
    type: 'position',
    label: 'Position',
    category: 'content',
    description: 'A point on the map with an optional radius or outline. A photo, a location or an event keeps where it is as a child named position.',
  },
  {
    type: 'track',
    label: 'Track',
    category: 'content',
    description:
      'The route something travelled: timestamped GPS points, live or from GPX files, summarised by their extent and time span. A device under /dev keeps its position as one, its `position` endpoint.',
  },
  {
    type: 'user',
    label: 'User',
    category: 'structure',
    description: 'An account that can sign in, under /home. Owns nodes, belongs to groups, and keeps its settings and shell history in its home directory.',
  },
  {
    type: 'group',
    label: 'Group',
    category: 'structure',
    description: "A set of users, under /etc/groups. A node's group, and any group in its ACL, decides who besides the owner may read or change it.",
  },
  {
    type: 'embedding',
    label: 'Embedding',
    category: 'system',
    description: 'A numeric fingerprint of an image, a face or a text, kept for similarity search: what finds photos by what they show and faces of the same person.',
  },
  {
    type: 'command',
    label: 'Command',
    category: 'system',
    description: "A built-in shell command, carrying its own description, arguments and flags. Commands a module adds are files in the module's bin directory instead.",
  },
  {
    type: 'log',
    label: 'Log',
    category: 'system',
    description:
      "An append-only record of entries kept for a retention period, such as the system log under /var/logs. A device's readings and events are logs under it, one an endpoint.",
  },
  {
    type: 'queue',
    label: 'Queue',
    category: 'system',
    description: 'A durable first-in, first-out buffer; reading an entry removes it. The pipeline engine takes its work from one.',
  },
  {
    type: 'pool',
    label: 'Pool',
    category: 'system',
    description: 'Background jobs waiting for a worker with the right resources, under /var/pools. `pool stat` shows what is waiting.',
  },
  {
    type: 'router',
    label: 'Router',
    category: 'system',
    description: 'A live broadcast channel: what is written reaches every current reader and nothing is kept. /dev/events is one.',
  },
  {
    type: 'null',
    label: 'Null',
    category: 'system',
    description: '/dev/null: reading it gives nothing and what is written to it is thrown away, for output nobody wants.',
  },
  {
    type: 'session',
    label: 'Session',
    category: 'system',
    description: 'A signed-in connection — a browser, an SSH login, a service — under /var/sessions. Removed when it ends.',
  },
  {
    type: 'tty',
    label: 'Terminal',
    category: 'system',
    description: 'An interactive terminal belonging to a session, with its size and working directory.',
  },
  {
    type: 'share-link',
    label: 'Share link',
    category: 'system',
    description:
      'A link that opens an album, and what it holds, to whoever has it, without signing in; under /var/links, with when it expires and how often it was opened. `share-link` makes, lists and turns them off.',
  },
  {
    type: 'device',
    label: 'Device',
    category: 'system',
    root: DEV_PATH,
    searchable: true,
    description:
      'Something that reports or can be switched, under /dev: a phone, a sensor, a plug, a camera. Its endpoints are its children, logs, tracks, controls and streams, and what is written to the device itself goes to its driver, which reads it into them.',
  },
  {
    type: 'control',
    label: 'Control',
    category: 'system',
    description:
      "An endpoint of a device that is written to change it: a switch, a dimmer, a setpoint. What is written goes to the device's driver; what is read are the states the device reported.",
  },
  {
    type: 'stream',
    label: 'Stream',
    category: 'system',
    description:
      "Live bytes from one writer to whoever reads, such as a camera's video under its device, which its driver writes. Nothing is kept: a reader gets the bytes from the moment it opens it (`cat /dev/front-door/main.ts > door.ts` records the camera until stopped). A page holds one open over a WebSocket at its `/file/` address, `?mode=w` as its writer, `?mode=r` as a reader.",
  },
  {
    type: 'socket',
    label: 'Socket',
    category: 'system',
    description:
      "A meeting point between one listener and its clients, such as a module's service and the pages that talk to it. Its owner listens on it and accepts connections; whoever may read and write it connects, each connection two-way whole messages between that client and the listener alone, and nothing is kept. A page connects over a WebSocket at its `/file/` address, `?mode=rw`.",
  },
  {
    type: 'device-key',
    label: 'Device key',
    category: 'system',
    description:
      "The key a device carries to write to /file/dev/<device> without signing in, as a phone posting its position does: the device's child .key, readable by the administrator alone. `device-key` makes, shows and takes it away.",
  },
  {
    type: 'device-app',
    label: 'App pairing',
    category: 'system',
    description:
      "The EiN app's pairing with a phone: a one-time pairing code waiting for the app and the token the app was given, each kept as its SHA-256, in the phone's child .app, readable by the administrator alone. `device-app` pairs the app and takes it away.",
  },
  {
    type: 'user-invite',
    label: 'Sign-in link',
    category: 'system',
    description:
      "A link an administrator makes for an account, with which its person chooses their own password once at /invite/<token> before it expires: the account's child .invite, readable by the administrator alone. `user-invite` makes, shows and takes it away.",
  },
  {
    type: 'app-password',
    label: 'App password',
    category: 'system',
    description:
      "A password of its own for one app or phone of an account, kept as its SHA-256 with what the app is called, when it was last used and where a phone's photos go: a child of the account's .apps, readable by the administrator alone. `app-password` makes, lists and takes them back.",
  },
];
