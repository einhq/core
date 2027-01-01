/**
 * A command asked over and over: a `refetch` made while a run is under way is answered by a run
 * that began after the call, one for however many calls, and settles only once that answer is in.
 */

import { assert, assertEquals } from '@std/assert';
import { createElement } from 'react';

const sent: { id: string; command?: string }[] = [];
let socket: { onmessage?: (event: { data: string }) => void };

/** A WebSocket that is open at once and keeps what is sent on it for the test to answer. */
class FakeSocket {
  static readonly OPEN = 1;
  readyState = FakeSocket.OPEN;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  constructor() {
    socket = this;
    queueMicrotask(() => this.onopen?.());
  }
  send(data: string) {
    sent.push(JSON.parse(data));
  }
  close() {}
}

/** As much of a document as React needs to run a component that draws nothing. */
const page = Object.assign(new EventTarget(), { nodeType: 9, hidden: false, defaultView: globalThis });
const container = Object.assign(new EventTarget(), { nodeType: 1, tagName: 'DIV', ownerDocument: page });
Object.assign(globalThis, {
  WebSocket: FakeSocket,
  HTMLIFrameElement: class {},
  document: page,
  window: globalThis,
  location: { protocol: 'http:', host: 'ein.test', pathname: '/' },
});

const pause = () => new Promise((resolve) => setTimeout(resolve, 10));

/** Wait until `done` holds, or fail after some seconds. */
async function until(what: string, done: () => boolean): Promise<void> {
  for (let i = 0; !done(); i++) {
    assert(i < 300, `never happened: ${what}`);
    await pause();
  }
}
const asks = () => sent.filter((message) => message.command === 'switch-show');
const answer = (data: string) => socket.onmessage?.({ data: JSON.stringify({ id: asks().at(-1)!.id, type: 'result', data }) });

Deno.test({
  name: 'a refetch made while a run is under way is answered by a run begun after it',
  // React's scheduler and the shell client's socket live as long as the page.
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { usePolledCommand } = await import('../useSystem.ts');
    const { createRoot } = await import('react-dom/client');

    let shown: ReturnType<typeof usePolledCommand<string>>;
    const Reader = () => {
      shown = usePolledCommand<string>('switch-show', true, 60_000);
      return null;
    };
    const root = createRoot(container as unknown as Element);
    root.render(createElement(Reader));
    await until('the first run', () => asks().length === 1);

    let settled = 0;
    for (const call of [shown!.refetch(), shown!.refetch()]) call.then(() => settled++);
    await pause();
    assertEquals(asks().length, 1);

    answer('off');
    await until('the run after it', () => asks().length === 2);
    assertEquals(settled, 0);

    answer('on');
    await until('both calls settle', () => settled === 2);
    await until('the new answer is shown', () => shown.data === 'on');
    assertEquals(asks().length, 2);

    // With nothing under way it asks at once.
    const again = shown!.refetch();
    await until('a run at once', () => asks().length === 3);
    answer('off');
    await again;
    root.unmount();
  },
});
