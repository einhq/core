/**
 * A command at a terminal asks whether its own stdout is the terminal, as isatty does, not
 * whether its session has one: in an interactive shell `cat pic.png` draws the picture, while
 * `cat pic.png > copy.png`, a pipe or `$(…)` get its bytes, and `ls` into a file has no colours;
 * a script asks the same of a descriptor with `[ -t 1 ]`.
 * The shell sets `TERM=1`, as the browser's terminal does; a captured run with `TERM=1` is no terminal.
 */

import { assertEquals, assertStringIncludes } from '@std/assert';
import { stripAnsiCode } from '@std/fmt/colors';
import { SystemTestHarness } from '../../../../testing/mod.ts';
import { InteractiveShell } from '../../../shell/interactive-shell.ts';
import type { ResourceHandleIf } from '../../../../registries/types.ts';
import { PATIENCE_MS } from '../../../../testing/patience.ts';

const decoder = new TextDecoder();

/** Read `handle` until what was read includes `text`. */
const readUntil = async (handle: ResourceHandleIf, text: string): Promise<string> => {
  let read = '';
  while (!read.includes(text)) {
    const chunk = await handle.read(64 * 1024, AbortSignal.timeout(PATIENCE_MS));
    if (chunk.length === 0) break;
    read += decoder.decode(chunk);
  }
  return read;
};

const BYTES = 'not really a picture';

Deno.test({
  name: 'terminal output: isatty, not the session',
  sanitizeResources: false,
  sanitizeOps: false,
}, async (t) => {
  const harness = new SystemTestHarness({ boot: true, ssh: false });
  const { vfs, cem, bufferManager } = await harness.start();
  const { sessionPath } = await harness.createHttpSession();
  const shell = new InteractiveShell({ vfs, cem, bufferManager, sessionPath });
  await shell.open();
  // stdout and stderr, as the terminal shows them
  const output = await shell.openIOHandle('stdout', 'r');

  try {
    const admin = await harness.createShellClient();
    try {
      await admin.execString(`mkdir -p /tty-out
        mknode -t file --as "name=pic.png" --as "mimetype=image/png" /tty-out/pic.png && printf '${BYTES}' > /tty-out/pic.png
        mknode -t file --as "name=clip.mp4" --as "mimetype=video/mp4" /tty-out/clip.mp4 && printf 'not really a video' > /tty-out/clip.mp4
        mknode -t file --as "name=2026-12-01 10:12 #2.png" --as "mimetype=image/png" '/tty-out/2026-12-01 10:12 #2.png'`);
    } finally {
      admin.close();
    }

    await t.step('cat into a file writes the bytes', async () => {
      assertEquals(await shell.run('cat /tty-out/pic.png > /tty-out/copy.png'), 0);
      assertEquals((await shell.runAndCapture('cat /tty-out/copy.png')).stdout, BYTES);
    });

    await t.step('cat into a pipe or $(…) passes the bytes on', async () => {
      assertEquals(await shell.run('cat /tty-out/pic.png | wc -c | sed "s/^/piped=/"'), 0);
      assertStringIncludes(await readUntil(output, `piped=${BYTES.length}`), `piped=${BYTES.length}`);
      assertEquals(await shell.run('x=$(cat /tty-out/pic.png); echo "got=$x"'), 0);
      assertStringIncludes(await readUntil(output, `got=${BYTES}`), `got=${BYTES}`);
    });

    await t.step('cat at the terminal draws it, in the foreground and as a job', async () => {
      assertEquals(await shell.run('cat /tty-out/pic.png'), 0);
      assertStringIncludes(await readUntil(output, '__IMG:/tty-out/pic.png'), '__IMG:/tty-out/pic.png');
      assertEquals(await shell.run('cat /tty-out/pic.png & wait'), 0);
      assertStringIncludes(await readUntil(output, '__IMG:/tty-out/pic.png'), '__IMG:/tty-out/pic.png');
    });

    await t.step('a video is drawn as a strip of frames, -s as ten', async () => {
      assertEquals(await shell.run('cat -s /tty-out/clip.mp4; echo clip-done'), 0);
      const markers = (await readUntil(output, 'clip-done')).split('\n').filter((line) => line.startsWith('__VID:'));
      assertEquals(markers.length, 10);
      assertEquals(markers.every((line) => line.startsWith('__VID:/tty-out/clip.mp4:')), true, markers.join('\n'));
    });

    await t.step('a preview marker percent-encodes its path, so a name with a space or a colon stays one word', async () => {
      assertEquals(await shell.run(`cat '/tty-out/2026-12-01 10:12 #2.png'`), 0);
      const marker = (await readUntil(output, '__IMG:')).split('\n').find((line) => line.startsWith('__IMG:'))!;
      assertEquals(marker.split(':').slice(0, 2), ['__IMG', '/tty-out/2026-12-01%2010%3A12%20%232.png']);
    });

    await t.step('ls into a file has neither colours nor columns, and lists the file, made before it runs', async () => {
      assertEquals(await shell.run('ls /tty-out > /tty-out/list.txt'), 0);
      assertEquals((await shell.runAndCapture('cat /tty-out/list.txt')).stdout, '2026-12-01 10:12 #2.png\nclip.mp4\ncopy.png\nlist.txt\npic.png\n');
    });

    await t.step('ls into a pipe writes a name to a line', async () => {
      assertEquals(await shell.run('ls /tty-out | wc -l | sed "s/^/counted=/"'), 0);
      assertStringIncludes(await readUntil(output, 'counted=5'), 'counted=5');
    });

    await t.step('ls at the terminal sets names in columns, -1 one to a line', async () => {
      const shown = async (line: string) => {
        assertEquals(await shell.run(`${line}; echo shown`), 0);
        return (await readUntil(output, 'shown\n')).split('\n').map((row) => stripAnsiCode(row).trim());
      };
      const columns = await shown('ls /tty-out');
      const names = ['clip.mp4', 'copy.png', 'list.txt', 'pic.png'];
      assertEquals(columns.some((row) => names.filter((name) => row.includes(name)).length > 1), true, columns.join('\n'));
      const lines = await shown('ls -1 /tty-out');
      for (const name of names) assertEquals(lines.includes(name), true, lines.join('\n'));
    });
    await t.step('test -t says the same of a descriptor as a command does of its stdout', async () => {
      const line = 'for fd in 0 1 2; do [ -t $fd ] && echo "t$fd=yes" || echo "t$fd=no"; done';
      assertEquals(await shell.run(`${line}; echo tested`), 0);
      const atTerminal = await readUntil(output, 'tested\n');
      for (const fd of [0, 1, 2]) assertStringIncludes(atTerminal, `t${fd}=yes`);
      assertEquals(await shell.run('[[ -t 1 ]] && test -t && echo tt=yes & wait'), 0);
      assertStringIncludes(await readUntil(output, 'tt=yes'), 'tt=yes');
      assertEquals(await shell.run('[ -t 1 ] > /tty-out/t.txt && echo file=yes || echo file=no'), 0);
      assertStringIncludes(await readUntil(output, 'file='), 'file=no');
      assertEquals(await shell.run('x=$([ -t 1 ] && echo yes || echo no); echo "sub=$x"; [ -t 1 ] | cat; echo "pipe=${PIPESTATUS[0]}"; [ -t 9 ]; echo "t9=$?"'), 0);
      const elsewhere = await readUntil(output, 't9=');
      assertStringIncludes(elsewhere, 'sub=no');
      assertStringIncludes(elsewhere, 'pipe=1');
      assertStringIncludes(elsewhere, 't9=1');
      assertEquals((await shell.runAndCapture('[ -t 1 ] && echo yes || echo no')).stdout, 'no\n');
    });
  } finally {
    await shell.close();
    await harness.stop();
  }
});
