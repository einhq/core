import { resolve } from '@std/path';
import { toText } from '@std/streams/to-text';
import { ulid } from '@std/ulid';
import { parseArgs } from '../../../../lib/args/mod.ts';
import { isTextMimetype } from '../../../../lib/media/mime.ts';
import { highlighter, languageFor } from '../../../shell/terminal/mod.ts';
import { NODE_TYPE_EMBEDDING } from '../../../../vfs/types/embedding.ts';
import { NODE_TYPE_FILE } from '../../../../vfs/types/file.ts';
import { NODE_TYPE_POSITION } from '../../../../vfs/types/position.ts';
import { NODE_TYPE_LOG } from '../../../../vfs/types/log.ts';
import { NODE_TYPE_CONTROL } from '../../../../vfs/types/device.ts';
import { NODE_TYPE_STREAM } from '../../../../vfs/types/stream.ts';
import { NODE_TYPE_NULL } from '../../../../vfs/types/null.ts';
import { NODE_TYPE_POOL } from '../../../../vfs/types/pool.ts';
import { NODE_TYPE_QUEUE } from '../../../../vfs/types/queue.ts';
import { NODE_TYPE_ROUTER } from '../../../../vfs/types/router.ts';
import { LogHandle } from '../../../../registries/log/mod.ts';
import { NodeAccessDeniedError } from '../../../../vfs/errors.ts';
import type { Command } from '../../command.ts';
import { signalExitCode } from '../../signal.ts';
import type { CmdReturn } from '../../types.ts';

const LOG_BATCH = 1000;
/** The most of a stream written at a time. */
const STREAM_CHUNK = 65_536;

/** Stdin's bytes to stdout as they arrive, until it ends or the command is interrupted. */
const catStdin = async (cmd: Command): CmdReturn => {
  for await (const chunk of cmd.stdin.chunks()) await cmd.write(chunk);
  return cmd.interrupted ? signalExitCode(cmd.signal ?? 'SIGINT') : 0;
};

type CatFlags = { s: boolean; l: boolean; t: boolean };

export const cat = async (cmd: Command): CmdReturn => {
  const flags = parseArgs(cmd.args, {
    boolean: ['s', 'l', 't'],
    alias: { s: 'small', l: 'large', t: 'timestamps' },
  });
  // No file, or `-`: copy stdin, as cat does — what `cat > file <<'EOF'` and `… | cat` rely on.
  const operands = flags._.length === 0 ? ['-'] : flags._.map(String);
  let status = 0;
  for (const operand of operands) {
    const code = operand === '-' ? await catStdin(cmd) : await catNode(cmd, resolve(cmd.cwd, operand), flags);
    if (cmd.interrupted) return code;
    if (code !== 0) status = 1;
  }
  return status;
};

/** One node's contents, as its type has them. */
const catNode = async (cmd: Command, path: string, flags: CatFlags): CmdReturn => {
  const highlight = highlighter(!cmd.tty);
  let mediaLines = Number.parseInt(cmd.env.MEDIA_LINES || '20');
  const encoder = new TextDecoder();

  if (flags.s) {
    mediaLines = Math.floor(mediaLines / 2);
  } else if (flags.l) {
    mediaLines = mediaLines * 2;
  }

  try {
    const node = await cmd.sys.vfs.get(cmd.access, path);

    switch (node.type) {
      // A control's states are kept as a log's entries are.
      case NODE_TYPE_CONTROL:
      case NODE_TYPE_LOG: {
        // Read without a signal: a log read given one blocks at the end for new
        // appends, which is `tail -f`, not cat.
        const handle = await cmd.sys.vfs.open(cmd.access, path, { mode: 'r' });
        try {
          // A log's entries carry the time they were written, which `read()` drops: a weight
          // series without its dates is a list of numbers. `-t` keeps it, one entry a line.
          if (flags.t && handle instanceof LogHandle) {
            while (!cmd.interrupted) {
              const entries = await handle.readEntries(LOG_BATCH);
              if (entries.length === 0) break;
              await cmd.write(entries.map((entry) => `${entry.createdAt.toISOString()}\t${JSON.stringify(entry.data)}\n`).join(''));
            }
            return cmd.interrupted ? 130 : 0;
          }
          while (!cmd.interrupted) {
            const chunk = await handle.read(LOG_BATCH);
            if (chunk.length === 0) break;
            await cmd.write(encoder.decode(chunk));
          }
        } finally {
          await handle.close();
        }
        return cmd.interrupted ? 130 : 0;
      }

      case 'track': {
        // Read without a signal, as a log is: a track's points as JSONL, in time order, to the end.
        const handle = await cmd.sys.vfs.open(cmd.access, path, { mode: 'r' });
        try {
          while (!cmd.interrupted) {
            const chunk = await handle.read(LOG_BATCH);
            if (chunk.length === 0) break;
            await cmd.write(encoder.decode(chunk));
          }
        } finally {
          await handle.close();
        }
        return cmd.interrupted ? 130 : 0;
      }

      case NODE_TYPE_NULL:
        return 0;

      // A stream is its bytes from now on, until its writer stops or the command is interrupted:
      // `cat /dev/front-door/main.ts > door.ts` records a camera. They are not written to a terminal.
      case NODE_TYPE_STREAM: {
        if (cmd.tty) {
          await cmd.writeError(`cat: ${path}: a live stream, which goes to a file: cat ${path} > <file>\n`);
          return 1;
        }
        const handle = await cmd.sys.vfs.open(cmd.access, path, { mode: 'r' });
        const stop = new AbortController();
        cmd.onInterrupt(() => stop.abort());
        try {
          while (!cmd.interrupted) {
            const chunk = await handle.read(STREAM_CHUNK, stop.signal).catch((error) => {
              if (stop.signal.aborted) return new Uint8Array(0);
              throw error;
            });
            if (chunk.length === 0) break;
            await cmd.write(chunk);
          }
        } finally {
          cmd.onInterrupt(null);
          await handle.close();
        }
        return cmd.interrupted ? 130 : 0;
      }

      case NODE_TYPE_ROUTER:
      // A pool streams a snapshot of its ready backlog and ends; unlike a
      // queue, reading it does not consume anything.
      case NODE_TYPE_POOL:
      case NODE_TYPE_QUEUE: {
        // Reading a queue takes each entry it shows, so it needs write access to the queue.
        const handle = await cmd.sys.vfs.open(cmd.access, path, { mode: 'r' }).catch((error) => {
          if (node.type === NODE_TYPE_QUEUE && error instanceof NodeAccessDeniedError) {
            throw new Error('reading a queue takes its entries, which needs write access to it; queue-peek shows them');
          }
          throw error;
        });
        try {
          const stream = handle.readable;
          const reader = stream.getReader();

          cmd.onInterrupt(() => {
            reader.cancel();
          });

          let hasNewline = false;

          while (true) {
            const { done, value } = await reader.read();
            if (done || cmd.interrupted) break;
            if (value) {
              const data = encoder.decode(value);
              await cmd.write(data);

              hasNewline = data.endsWith('\n');
            }
          }

          if (!hasNewline) {
            await cmd.write('\n');
          }

          cmd.onInterrupt(null);
        } finally {
          await handle.close();
        }
        return cmd.interrupted ? 130 : 0;
      }

      case NODE_TYPE_EMBEDDING:
      case NODE_TYPE_POSITION: {
        const handle = await cmd.sys.vfs.open(cmd.access, path, { mode: 'r' });
        try {
          const content = await toText(handle.readable);

          // A position node exists before it has a shape, and an embedding before it is computed — that is empty
          // content, not a parse error.
          if (content.trim() === '') return 0;

          await cmd.writeJSON(JSON.parse(content));
        } finally {
          await handle.close();
        }
        return 0;
      }

      case NODE_TYPE_FILE: {
        const attrs = node.attrs as { mimetype?: string };
        const mimetype = attrs.mimetype || '';
        const outputId = ulid();

        // Anything but text goes to a file or a pipe as its bytes: `cat clip.mp4 > copy.mp4`.
        if (!cmd.tty && !isTextMimetype(mimetype)) {
          const handle = await cmd.sys.vfs.open(cmd.access, path, { mode: 'r' });
          try {
            for await (const chunk of handle.readable) {
              if (cmd.interrupted) break;
              await cmd.write(chunk);
            }
          } finally {
            await handle.close();
          }
          return cmd.interrupted ? 130 : 0;
        }

        // On a terminal, media is written as markers, one per line of the preview, which the terminal renders. The
        // path in a marker is percent-encoded a segment at a time, so a name with a space, a colon or a `#` keeps the
        // marker one word and is already the path of its `/file` URL.
        const markerPath = path.split('/').map(encodeURIComponent).join('/');
        if (mimetype.startsWith('image/')) {
          for (let i = 0; i < mediaLines; i++) {
            await cmd.write(`__IMG:${markerPath}:${outputId}:${mediaLines}:${i}\n`);
          }
          return 0;
        }

        if (mimetype.startsWith('video/')) {
          for (let i = 0; i < mediaLines; i++) {
            await cmd.write(`__VID:${markerPath}:${outputId}:${mediaLines}:${i}\n`);
          }
          return 0;
        }

        if (mimetype.startsWith('audio/')) {
          for (let i = 0; i < 2; i++) {
            await cmd.write(`__AUD:${markerPath}:${outputId}:${2}:${i}\n`);
          }
          return 0;
        }

        if (isTextMimetype(mimetype)) {
          const handle = await cmd.sys.vfs.open(cmd.access, path, { mode: 'r' });
          try {
            const content = await toText(handle.readable);

            const lang = languageFor({ name: path, mimetype, firstLine: content.split('\n', 1)[0] });
            if (lang) {
              await cmd.write(highlight(content, lang));
            } else {
              await cmd.write(content);
            }
          } finally {
            await handle.close();
          }
          return 0;
        }

        await cmd.writeError(`cat: ${path}: unsupported mimetype '${mimetype}'\n`);
        return 1;
      }

      default:
        await cmd.writeError(`cat: ${path}: unsupported node type '${node.type}'\n`);
        return 1;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(error);
    await cmd.writeError(`cat: ${path}: ${message}\n`);
    return 1;
  }
};

cat.spec = {
  name: 'cat',
  effect: 'read' as const,
  json: false,
  description:
    "Print nodes' contents, one after the other: a text file, a log (one JSON entry a line), a position or an embedding (JSON), a stream (its bytes from now on, to a file); a picture, video or recording is a preview on a terminal and its bytes to a file or a pipe",
  args: [
    {
      name: 'path',
      type: 'path' as const,
      description: 'nodes to output, one after the other; without one, or for -, stdin is copied',
      optional: true,
      variadic: true,
    },
  ],
  flags: [
    { name: 's', type: 'bool' as const, description: 'small media preview (mediaLines / 2)' },
    { name: 'l', type: 'bool' as const, description: 'large media preview (mediaLines * 2)' },
    { name: 't', type: 'bool' as const, description: "log: each entry's time (ISO 8601, UTC) first, a tab, then the entry" },
    { name: 'timestamps', type: 'bool' as const, description: "log: each entry's time (ISO 8601, UTC) first, a tab, then the entry" },
  ],
  examples: [
    'cat /archive/albums/Exempelalbum_2019/files/notes.txt',
    'cat -t /archive/people/Anna_Exempel/measurements/weight',
  ],
  returns: 'the node\'s contents; with -t on a log, lines like 2016-09-04T16:13:27.739Z<TAB>{"value":83.4}.',
};
