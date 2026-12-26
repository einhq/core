/**
 * The shell client as a phone's browser brings a tab back from the background: a socket that died
 * there without a word is dropped and opened again, and a socket that fails to open just after the
 * page is shown again is tried again rather than EiN counted out of reach.
 */

import { assert, assertEquals } from '@std/assert';

/** A WebSocket the test opens, answers and closes by hand. */
class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static made: FakeSocket[] = [];
  readyState = FakeSocket.CONNECTING;
  sent: { type: string; id: string; [key: string]: unknown }[] = [];
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.made.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = FakeSocket.CLOSED;
  }
  open() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }
  fail() {
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.({ code: 1006 });
  }
  answer(id: string, data: unknown) {
    this.onmessage?.({ data: JSON.stringify({ type: 'result', id, data }) });
  }
  static last(): FakeSocket {
    return FakeSocket.made.at(-1)!;
  }
}

/** A clock the test moves on by hand: the client's timers and `Date.now`. */
const clock = (() => {
  let now = 1_000_000;
  let nextId = 1;
  const timers = new Map<number, { at: number; run: () => void }>();
  Object.assign(globalThis, {
    setTimeout: (run: () => void, ms = 0) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, run });
      return id;
    },
    clearTimeout: (id: number) => timers.delete(id),
  });
  Date.now = () => now;
  return {
    async tick(ms: number) {
      const until = now + ms;
      for (;;) {
        await flush();
        const due = [...timers].filter(([, timer]) => timer.at <= until).sort(([, a], [, b]) => a.at - b.at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].run();
      }
      now = until;
      await flush();
    },
  };
})();

const page = new EventTarget() as EventTarget & { hidden: boolean };
page.hidden = false;
Object.assign(globalThis, {
  WebSocket: FakeSocket,
  CloseEvent: class extends Event {
    constructor(type: string, readonly init: { code: number }) {
      super(type);
    }
    get code() {
      return this.init.code;
    }
  },
  document: page,
  location: { protocol: 'http:', host: 'ein.test', pathname: '/' },
});

async function flush() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

const show = () => {
  page.hidden = false;
  page.dispatchEvent(new Event('visibilitychange'));
};

Deno.test('a page shown again drops a socket that does not answer, and keeps one that does', async () => {
  const { execCommand, initShellClient, shellClientConnected, shellUnreachable } = await import('../shell-client.ts');
  initShellClient();
  const first = FakeSocket.last();
  first.open();
  assert(shellClientConnected.value);

  // Answered: the socket stays.
  show();
  const probe = first.sent.at(-1)!;
  assertEquals(probe.type, 'exec.cancel');
  first.answer(probe.id, { cancelled: false });
  await flush();
  await clock.tick(5000);
  assertEquals(FakeSocket.last(), first);

  // Silent: dropped after the probe's timeout, and another opens at once, EiN still in reach. What
  // the page asked for after the probe is asked again on it.
  show();
  const asked = execCommand<string>('ls /');
  await flush();
  assertEquals(first.sent.at(-1)!.command, 'ls /');
  await clock.tick(3000);
  const second = FakeSocket.last();
  assert(second !== first);
  assertEquals(shellClientConnected.value, false);
  assertEquals(shellUnreachable.value, false);
  second.open();
  assert(shellClientConnected.value);
  await flush();
  const again = second.sent.at(-1)!;
  assertEquals(again.command, 'ls /');
  second.answer(again.id, 'home');
  assertEquals(await asked, 'home');

  // A socket that fails to open just after the page is shown again is tried again soon; EiN counts
  // as out of reach only once the unreachable timer has run.
  second.fail();
  show();
  const third = FakeSocket.last();
  assert(third !== second);
  third.fail();
  assertEquals(shellUnreachable.value, false);
  await clock.tick(500);
  const fourth = FakeSocket.last();
  assert(fourth !== third);
  fourth.fail();
  assertEquals(shellUnreachable.value, false);
  await clock.tick(5000);
  assert(shellUnreachable.value);
  FakeSocket.last().open();
  assertEquals(shellUnreachable.value, false);

  // Long after it was shown, a failed open counts EiN out of reach at once, as before.
  await clock.tick(10_000);
  FakeSocket.last().fail();
  await clock.tick(2000);
  FakeSocket.last().fail();
  assert(shellUnreachable.value);
});

Deno.test('a held client opens no socket until it is let go, and then only one that was asked for', async () => {
  const { execCommand, shellClientConnected } = await import('../shell-client.ts');
  const { holdShellClient } = await import('../shell-hold.ts');
  FakeSocket.last().open();
  FakeSocket.last().fail();
  const made = FakeSocket.made.length;
  const hold = Promise.withResolvers<void>();
  holdShellClient(hold.promise);
  await clock.tick(2000);
  const asked = execCommand<string>('ls /');
  await flush();
  assertEquals([FakeSocket.made.length, shellClientConnected.value], [made, false]);
  hold.resolve();
  await flush();
  assertEquals(FakeSocket.made.length, made + 1);
  FakeSocket.last().open();
  await flush();
  FakeSocket.last().answer(FakeSocket.last().sent.at(-1)!.id, 'home');
  assertEquals(await asked, 'home');

  holdShellClient(Promise.resolve());
  await flush();
  assertEquals(FakeSocket.made.length, made + 1);
});
