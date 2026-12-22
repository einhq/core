/**
 * Who reads the page, as every component learns it: one question to EiN however many ask, an answer
 * that reaches a component whenever it comes, and a question that failed asked again by the next.
 */

import { assert, assertEquals } from '@std/assert';
import { createElement, useLayoutEffect } from 'react';
import type { AccessIds } from '../../lib/access.ts';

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

/** Wait until `done` holds, or fail after some seconds. */
async function until(what: string, done: () => boolean): Promise<void> {
  for (let i = 0; !done(); i++) {
    assert(i < 300, `never happened: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
const questions = () => sent.filter((message) => message.command === 'user-whoami');
const answer = (message: Record<string, unknown>) => socket.onmessage?.({ data: JSON.stringify({ id: questions().at(-1)!.id, ...message }) });

Deno.test({
  name: 'a failed question is asked again, and its answer reaches a component between its first render and its effects',
  // React's scheduler and the shell client's socket live as long as the page.
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { loadAccessIds, useAccessIds } = await import('../useAccessIds.ts');
    const { createRoot } = await import('react-dom/client');

    const failed = [loadAccessIds(), loadAccessIds()];
    await until('the first question', () => questions().length > 0);
    answer({ type: 'error', error: 'no answer' });
    assertEquals(await Promise.all(failed), [null, null]);
    assertEquals(questions().length, 1);

    const asked = loadAccessIds();
    await until('the second question', () => questions().length === 2);

    const reader = { uid: 1000, gids: [100], admin: true };
    const seen: (AccessIds | null)[] = [];
    const Reader = ({ onShown }: { onShown?: () => void }) => {
      seen.push(useAccessIds());
      useLayoutEffect(() => onShown?.(), []);
      return null;
    };
    const root = createRoot(container as unknown as Element);
    root.render(createElement(Reader, { onShown: () => answer({ type: 'result', data: reader }) }));
    await until('the component knows the reader', () => seen.at(-1) != null);
    assertEquals(seen[0], null);
    assertEquals(seen.at(-1), reader);
    assertEquals(await asked, reader);

    // A component that mounts later knows the reader from its first render, and asks nothing.
    seen.length = 0;
    root.render(createElement(Reader, { key: 'later' }));
    await until('the later component is drawn', () => seen.length > 0);
    assertEquals(seen[0], reader);
    assertEquals(questions().length, 2);
    root.unmount();
  },
});
