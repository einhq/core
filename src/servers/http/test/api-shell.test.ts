/**
 * API shell WebSocket exec: command output larger than the capture pipe
 * capacity (64KB) must be returned, not deadlock the exec, a script reads the exec's `stdin`,
 * `exec.cancel` hangs up one running exec, and a loop that does no I/O leaves the server to
 * everyone else.
 */

import { assert, assertEquals, assertLess } from '@std/assert';
import { SystemTestHarness } from '../../../testing/mod.ts';
import { API_SHELL_EXEC_TIMEOUT_MS, API_SHELL_MAX_CAPTURE_BYTES } from '../ws/api-shell-handler.ts';
import { PATIENCE_MS, threadCpuMs } from '../../../testing/patience.ts';

const harness = new SystemTestHarness({ ssh: false });

Deno.test({
  name: 'API shell exec',
  sanitizeResources: false,
  sanitizeOps: false,
}, async (t) => {
  const instance = await harness.start();
  const shell = await harness.createShellClient();

  try {
    await t.step('allows corpus-sized UI mutations while retaining a deadline', () => {
      // Unknown-face merges can update 500+ VFS nodes serially; the deadline
      // leaves those valid commands room to finish.
      assertEquals(API_SHELL_EXEC_TIMEOUT_MS, 10 * 60_000);
    });

    await t.step('returns output larger than the capture pipe capacity', async () => {
      // seq 1 20000 emits ~108KB — well past the 64KB pipe capacity
      const out = await shell.execString('seq 1 20000');
      const lines = out.trimEnd().split('\n');
      assertEquals(lines.length, 20000);
      assertEquals(lines[0], '1');
      assertEquals(lines[lines.length - 1], '20000');
    });

    await t.step('rejects output above the shared capture ceiling and remains usable', async () => {
      const result = await shell.exec('seq 1 1000000');

      assertEquals(result.success, false);
      assertEquals((result.rawResponse as { code?: string }).code, 'OUTPUT_LIMIT_EXCEEDED');
      assert(result.error?.includes(`${API_SHELL_MAX_CAPTURE_BYTES}-byte output limit`));
      assertEquals(await shell.execString('echo still-alive'), 'still-alive\n');
    });

    await t.step('a failed script answers with its exit code and what it printed before the failing line', async () => {
      // The chat drawer runs a proposed change as one `set -e` script and shows the card what happened.
      const result = await shell.exec('set -e\n# a comment\necho before\nfalse\necho after');
      assertEquals(result.success, false);
      const raw = result.rawResponse as { exitCode?: number; output?: string; message?: string };
      assertEquals(raw.exitCode, 1);
      assertEquals(raw.output, 'before\n');
      assertEquals(await shell.execString('echo before\nfalse\necho after'), 'before\nafter\n');
    });

    await t.step('json: false runs the script as a terminal would, and hands back the text', async () => {
      // The same script, with and without JSON mode — the approval card wants what a person reads.
      const json = await shell.exec('mkdir -p /tmp/json-mode && echo $JSON_OUTPUT');
      assertEquals(json.success, true);
      const plain = await shell.exec('mkdir -p /tmp/text-mode && echo "[$JSON_OUTPUT]"', { json: false });
      assertEquals(plain.success, true);
      assertEquals(plain.data, '[]\n');
      // And the shell's own env is untouched by the run.
      assertEquals((await shell.exec('echo $JSON_OUTPUT')).data, 1);
      const failed = await shell.exec('echo out\nmkdir /tmp/text-mode/x/y', { json: false });
      assertEquals(failed.success, false);
      const raw = failed.rawResponse as { output?: string; stderr?: string; exitCode?: number };
      assertEquals(raw.output, 'out\n');
      assert(raw.stderr?.includes('Node not found: /tmp/text-mode/x'), raw.stderr);
      assertEquals(raw.exitCode, 1);
    });

    await t.step('an answer says read only when nothing in the script wrote', async () => {
      const read = (result: { rawResponse?: unknown }) => (result.rawResponse as { read?: boolean }).read === true;
      assert(read(await shell.exec('ls /tmp && echo $(pwd)')));
      // A command whose spec says it writes, however deep in the line, and a redirection into a file.
      assertEquals(read(await shell.exec('ls /tmp && mkdir -p /tmp/read-mark')), false);
      assertEquals(read(await shell.exec('echo $(mkdir -p /tmp/read-mark/sub)')), false);
      assertEquals(read(await shell.exec('echo kept > /tmp/read-mark/out.txt')), false);
      // Asking for a command's help runs nothing of it.
      assert(read(await shell.exec('mkdir --help')));
    });

    await t.step('stdin is what the script reads, larger than a pipe holds or left unread', async () => {
      const text = 'x'.repeat(200_000);
      assertEquals(await shell.execJson('wc -c', { stdin: text }), 200_000);
      // A script that never reads it ends as it would without.
      assertEquals(await shell.execString('echo done', { stdin: text }), 'done\n');
      // The next exec without stdin is not handed the rest.
      assertEquals(await shell.execString('echo again'), 'again\n');
    });

    await t.step('without stdin a script reads end of file at once', async () => {
      const options = {};
      assertEquals(await shell.execJson('wc -c', options), 0);
      assertEquals(await shell.execString('cat; read LINE; echo "read $?"', options), 'read 1\n');
      // Also beside an exec that is sent some, and after it.
      const [sent, none] = await Promise.all([shell.execJson('wc -c', { ...options, stdin: 'four' }), shell.execJson('wc -c', options)]);
      assertEquals([sent, none], [4, 0]);
      assertEquals(await shell.execJson('wc -c', options), 0);
    });

    await t.step('stops a command at its deadline and leaves the shell reusable', async () => {
      const guardedShell = await harness.openShell();

      try {
        const concurrent = guardedShell.runAndCapture('sleep 0.15 && echo concurrent', undefined, {
          timeoutMs: PATIENCE_MS,
        });
        const started = Date.now();
        const result = await guardedShell.runAndCapture('sleep 60', undefined, {
          maxOutputBytes: 1024,
          timeoutMs: 50,
        });

        assertEquals(result.errorCode, 'EXEC_TIMEOUT');
        assert(result.stderr.includes('timed out after 50 ms'));

        // What the command wrote before the deadline is kept, ahead of the
        // verdict: a pipeline step stopped at its deadline has nothing else to
        // say about where it got to.
        const partial = await guardedShell.runAndCapture('echo got-here; echo phase-two >&2; sleep 60', undefined, {
          timeoutMs: 50,
        });
        assertEquals(partial.errorCode, 'EXEC_TIMEOUT');
        assertEquals(partial.stdout, 'got-here\n');
        assert(partial.stderr.startsWith('phase-two\n'), `expected the written stderr first, got ${JSON.stringify(partial.stderr)}`);
        assert(partial.stderr.endsWith('timed out after 50 ms'));
        assertLess(Date.now() - started, 30_000);
        assertEquals((await concurrent).stdout, 'concurrent\n');
        assertEquals((await guardedShell.runAndCapture('echo reusable')).stdout, 'reusable\n');
      } finally {
        await guardedShell.close();
      }
    });

    await t.step('exec.cancel hangs up one running exec and leaves the others and the shell alone', async () => {
      const controller = new AbortController();
      const started = Date.now();
      const cancelled = shell.exec('sleep 60; echo finished', { signal: controller.signal });
      const other = shell.exec('sleep 0.3; echo other');
      setTimeout(() => controller.abort(), 100);

      const result = await cancelled;
      assertEquals(result.success, false);
      assertLess(Date.now() - started, 30_000);
      const untouched = await other;
      assertEquals(untouched.success, true);
      assert(String(untouched.data).endsWith('other\n'), `the other exec ran to its end: ${JSON.stringify(untouched.data)}`);
      assertEquals(await shell.execString('echo still-alive'), 'still-alive\n');
    });

    await t.step('a loop without I/O leaves the server answering, and exec.cancel ends it', async () => {
      const other = await harness.createShellClient();
      try {
        const controller = new AbortController();
        const looping = shell.exec('while ((1)); do :; done', { signal: controller.signal });
        await new Promise((resolve) => setTimeout(resolve, 200));

        // The loop ends only when it is cancelled, so what is answered here is answered beside it.
        assertEquals(await other.execString('echo answered'), 'answered\n');
        await (await fetch(instance.baseUrl)).body?.cancel();

        controller.abort();
        assertEquals((await looping).success, false);
        assertEquals(await shell.execString('echo still-alive'), 'still-alive\n');
      } finally {
        other.close();
      }
    });

    await t.step('a value that doubles ends its command, not the process, and holds the event loop for no step of it', async () => {
      let longest = 0;
      let last = threadCpuMs();
      const ticks = setInterval(() => {
        const now = threadCpuMs();
        longest = Math.max(longest, now - last);
        last = now;
      }, 10);
      const result = await shell.exec('s=x; while :; do s=$s$s; done');
      clearInterval(ticks);
      assertEquals(result.success, false);
      assert(String(result.error).includes('value too large'), String(result.error));
      // Between two ticks of a timer, in CPU: the wait for a core on a busy machine is not a loop held.
      assertLess(longest, 1500);
      assertEquals(await shell.execString('echo still-alive'), 'still-alive\n');
    });

    await t.step('cancelling an exec that is not running says so', async () => {
      const raw = await shell.exec('true');
      assertEquals(raw.success, true);
      const ws = shell as unknown as { request: (payload: Record<string, unknown>) => Promise<{ data: unknown }> };
      assertEquals((await ws.request({ type: 'exec.cancel', params: ['req-gone'] })).data, { cancelled: false });
    });

    await t.step('a subscription to a folder opened through a softlink hears of what is written there', async () => {
      await shell.exec('mkdir -p /tmp/live/real /tmp/live/list && ln -s /tmp/live/real /tmp/live/list/link');
      const heard: string[] = [];
      const unsubscribe = await shell.subscribeNodes({ pathPrefix: '/tmp/live/list/link', recursive: false, eventTypes: ['created'] }, (event) => heard.push(event.path));
      // The write is answered after its events were pushed on the same socket.
      await shell.exec('mkfile /tmp/live/real/two.txt');
      assertEquals(heard, ['/tmp/live/real/two.txt']);
      await unsubscribe();
    });

    await t.step('a subscription is told when a softlink above its folder is pointed elsewhere', async () => {
      await shell.exec('mkdir -p /tmp/turn/a/inner /tmp/turn/b/inner && ln -s /tmp/turn/a /tmp/turn/l');
      let told = 0;
      const unsubscribe = await shell.subscribeNodes({ pathPrefix: '/tmp/turn/l/inner', recursive: false }, () => {}, () => told++);
      await shell.exec('rm /tmp/turn/l && ln -s /tmp/turn/b /tmp/turn/l');
      assertEquals(told, 2);
      await unsubscribe();
    });

    await t.step('survives rapid API and interactive socket teardown', async () => {
      const wsBase = instance.baseUrl.replace('http', 'ws');

      for (let i = 0; i < 4; i++) {
        const sockets = [
          new WebSocket(`${wsBase}/__shell`),
          new WebSocket(`${wsBase}/__shell?mode=interactive`),
        ];

        await Promise.all(sockets.map((socket) =>
          new Promise<void>((resolve, reject) => {
            socket.onopen = () => {
              socket.close();
              resolve();
            };
            socket.onerror = () => reject(new Error('rapid reconnect socket failed'));
          })
        ));
      }

      await new Promise((resolve) => setTimeout(resolve, 100));
      assertEquals(await shell.execString('echo connected'), 'connected\n');
    });
  } finally {
    shell.close();
    await harness.stop();
  }
});
