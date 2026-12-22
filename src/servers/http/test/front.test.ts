/**
 * The front that owns the HTTP port: a page's socket on a socket node talks with a listener's worker
 * while EiN's own thread is held; the address a request is from is its client's, never one it names
 * itself or the front's; EiN's server answers nobody but the front; bodies pass whole both ways, a
 * reader that goes stops its answer, and a socket opened on a connection other requests were made
 * on works as any other; a stopping server, or one whose front fails, frees its port and closes the
 * sockets with 1001.
 */

import { assert, assertEquals } from '@std/assert';
import { NODE_SOCKET_CLOSE } from '../../../lib/api/node-socket.ts';
import { ADMIN_ACCESS } from '../../../lib/access/mod.ts';
import { pathEnv } from '../../../lib/paths.ts';
import { isSocketListener, type SocketListener } from '../../../registries/socket/types.ts';
import { SystemTestHarness } from '../../../testing/mod.ts';
import { startFront } from '../front/front.ts';
import { startHttpServer } from '../http-server.ts';

const WebSocketWithHeaders = WebSocket as unknown as new (url: string, options: { headers: HeadersInit }) => WebSocket;

/** A worker that answers each message of the ports it is given with the same bytes. */
const ECHO = `onmessage = ({ data: port }) => { port.onmessage = ({ data }) => port.postMessage(data); };`;

/** Hold this thread for `ms`. */
function hold(ms: number) {
  const until = performance.now() + ms;
  while (performance.now() < until);
}

/** A page in a worker: it opens `url` with `cookie`, sends a message every 10 ms and answers the longest it waited for one back, in ms, after `ms`. */
const PAGE = `onmessage = ({ data: { url, cookie, ms } }) => {
  const ws = new WebSocket(url, { headers: { cookie } });
  ws.binaryType = 'arraybuffer';
  let longest = 0, count = 0;
  ws.onopen = () => {
    postMessage('open');
    const timer = setInterval(() => ws.send(new Float64Array([performance.now()])), 10);
    setTimeout(() => { clearInterval(timer); ws.close(); postMessage({ longest, count }); }, ms);
  };
  ws.onmessage = ({ data }) => { count++; longest = Math.max(longest, performance.now() - new Float64Array(data)[0]); };
};`;

const worker = (code: string) => new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })), { type: 'module' });

Deno.test({ name: 'the HTTP front', sanitizeOps: false, sanitizeResources: false }, async (t) => {
  const harness = new SystemTestHarness({ ssh: false });
  const { vfs, httpPort } = await harness.start();
  const { cookie } = await harness.createHttpSession();
  const base = `http://127.0.0.1:${httpPort}`;
  const url = `ws://127.0.0.1:${httpPort}/file/tmp/game?mode=rw`;
  await vfs.ensure(ADMIN_ACCESS, 'directory', '/', 'tmp', { props: { mode: 0o777 } });
  await vfs.create(ADMIN_ACCESS, 'socket', '/tmp', 'game', { props: { mode: 0o666 } });
  const listen = async () => {
    const listener = await vfs.open(ADMIN_ACCESS, '/tmp/game', { mode: 'r' });
    assert(isSocketListener(listener));
    return listener as SocketListener;
  };

  try {
    await t.step("a socket's messages reach a listener's worker and come back while EiN's thread is held", async () => {
      const listener = await listen();
      const echo = worker(ECHO);
      const page = worker(PAGE);
      const opened = Promise.withResolvers<void>();
      const measured = Promise.withResolvers<{ longest: number; count: number }>();
      page.onmessage = ({ data }) => data === 'open' ? opened.resolve() : measured.resolve(data);
      page.postMessage({ url, cookie, ms: 1500 });
      const connection = (await listener.accept(undefined, { handOn: true }))!;
      echo.postMessage(connection.port, [connection.port!]);
      await opened.promise;
      hold(1000);
      const { longest, count } = await measured.promise;
      assert(longest < 500, `a message took ${longest} ms`);
      assert(count > 50, `${count} messages came back`);
      assertEquals((await connection.read(1)).length, 0);
      echo.terminate();
      page.terminate();
      await listener.close();
    });

    await t.step('what either end says last arrives before the end', async () => {
      const listener = await listen();
      const open = () => {
        const ws = new WebSocketWithHeaders(url, { headers: { cookie } });
        ws.binaryType = 'arraybuffer';
        return ws;
      };
      for (let round = 0; round < 25; round++) {
        const page = open();
        const opened = new Promise((resolve) => page.onopen = resolve);
        const first = (await listener.accept())!;
        await opened;
        page.send(new Uint8Array([1]));
        page.send(new Uint8Array([2, 3]));
        page.close();
        assertEquals([await first.read(9), await first.read(9), await first.read(9)].map((each) => [...each]), [[1], [2, 3], []]);

        const other = open();
        const heard: number[][] = [];
        other.onmessage = ({ data }) => heard.push([...new Uint8Array(data)]);
        const closed = new Promise<CloseEvent>((resolve) => other.onclose = resolve);
        const second = (await listener.accept())!;
        await second.write(new Uint8Array([4]));
        await second.write(new Uint8Array([5]));
        await second.close();
        assertEquals((await closed).code, NODE_SOCKET_CLOSE.ended);
        assertEquals(heard, [[4], [5]]);
      }
      await listener.close();
    });

    await t.step('a socket opens on a connection other requests were made on', async () => {
      const listener = await listen();
      const conn = await Deno.connect({ hostname: '127.0.0.1', port: httpPort });
      const buffer = new Uint8Array(65536);
      const answer = async (request: string, until: string) => {
        await conn.write(new TextEncoder().encode(request));
        let got = '';
        while (!got.includes(until)) got += new TextDecoder('latin1').decode(buffer.subarray(0, (await conn.read(buffer))!));
        return got;
      };
      const head = `Host: 127.0.0.1:${httpPort}\r\nCookie: ${cookie}\r\n`;
      for (let i = 0; i < 2; i++) assert((await answer(`GET /__session HTTP/1.1\r\n${head}\r\n`, '\r\n\r\n')).startsWith('HTTP/1.1 204'));
      const upgrade = 'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n';
      assert((await answer(`GET /file/tmp/game?mode=rw HTTP/1.1\r\n${head}${upgrade}\r\n`, '\r\n\r\n')).startsWith('HTTP/1.1 101'));
      const connection = (await listener.accept(undefined, { handOn: true }))!;
      assert(connection.port, 'the front holds it');
      connection.port.postMessage(new Uint8Array([7, 8]));
      const count = await conn.read(buffer);
      assertEquals([...buffer.subarray(0, count!)], [0x82, 2, 7, 8]);
      conn.close();
      assertEquals((await connection.read(1)).length, 0);
      await listener.close();
    });

    await t.step('a body passes whole both ways', async () => {
      const body = new Uint8Array(5_000_003);
      for (let i = 0; i < body.length; i += 65536) crypto.getRandomValues(body.subarray(i, i + 65536));
      const put = await fetch(`${base}/file/tmp/big.bin`, { method: 'PUT', headers: { cookie }, body });
      assert(put.ok, `${put.status}`);
      await put.body?.cancel();
      const got = new Uint8Array(await (await fetch(`${base}/file/tmp/big.bin`, { headers: { cookie } })).arrayBuffer());
      assertEquals(got.length, body.length);
      assertEquals(await crypto.subtle.digest('SHA-256', got), await crypto.subtle.digest('SHA-256', body));
      const range = await fetch(`${base}/file/tmp/big.bin`, { headers: { cookie, range: 'bytes=1000-1999' } });
      assertEquals([range.status, new Uint8Array(await range.arrayBuffer())], [206, body.slice(1000, 2000)]);
    });

    await t.step('a server whose front fails says so, frees its port and closes the sockets with 1001', async () => {
      // The front's worker, for the test to make it fail.
      const OwnWorker = globalThis.Worker;
      let front: Worker | undefined;
      globalThis.Worker = class extends OwnWorker {
        constructor(url: string | URL, options?: WorkerOptions) {
          super(url, options);
          front = this;
        }
      };
      const env = { ...pathEnv(), COOKIE_NAME: cookie.split('=')[0] };
      const listening = Promise.withResolvers<number>();
      const served = startHttpServer({
        ...harness.instance!,
        port: 0,
        signal: new AbortController().signal,
        rootPath: '/',
        env,
        onListen: ({ port }) => listening.resolve(port),
      })
        .then(() => 'ended', (error) => error.message as string);
      globalThis.Worker = OwnWorker;
      const port = await listening.promise;

      const listener = await listen();
      const pages = ['/file/tmp/game?mode=rw', '/__shell'].map((path) => {
        const page = new WebSocketWithHeaders(`ws://127.0.0.1:${port}${path}`, { headers: { cookie } });
        return { opened: new Promise((resolve) => page.onopen = resolve), closed: new Promise<CloseEvent>((resolve) => page.onclose = resolve) };
      });
      await listener.accept(undefined, { handOn: true });
      await Promise.all(pages.map(({ opened }) => opened));

      const started = performance.now();
      front!.postMessage(null);
      assertEquals((await Promise.all(pages.map(({ closed }) => closed))).map(({ code }) => code), [1001, 1001]);
      assert((await served).startsWith('the HTTP front failed'), 'it says why it ended');
      assert(performance.now() - started < 4000, 'it ended at once');
      Deno.listen({ port }).close();
      await listener.close();
    });

    await t.step('a stopped server frees its port and closes the sockets with 1001', async () => {
      const listener = await listen();
      const page = new WebSocketWithHeaders(url, { headers: { cookie } });
      const closed = new Promise<CloseEvent>((resolve) => page.onclose = resolve);
      await listener.accept(undefined, { handOn: true });
      if (page.readyState !== WebSocket.OPEN) await new Promise((resolve) => page.onopen = resolve);
      const started = performance.now();
      await harness.stop();
      assertEquals((await closed).code, 1001);
      assert(performance.now() - started < 4000, 'it stopped at once');
      Deno.listen({ port: httpPort }).close();
    });
  } finally {
    await harness.stop();
  }
});

Deno.test({ name: "the front says whose a request is, and only the front's requests have a client", sanitizeOps: false, sanitizeResources: false }, async () => {
  const stopping = new AbortController();
  const front = startFront({ hostname: '127.0.0.1', port: 0, signal: stopping.signal, connect: () => Promise.resolve(new Response('no', { status: 403 })) });
  const gone = Promise.withResolvers<void>();
  const server = Deno.serve({ hostname: '127.0.0.1', port: 0, signal: stopping.signal, onListen: () => {} }, async (req, { remoteAddr }) => {
    if (new URL(req.url).pathname === '/endless') {
      return new Response(new ReadableStream({ pull: (c) => c.enqueue(new Uint8Array(65536)), cancel: () => gone.resolve() }));
    }
    const client = await front.clientOf(remoteAddr);
    return Response.json({ client: client?.port, peer: remoteAddr.port });
  });
  const { port } = await front.listen(server.addr.port);

  const conn = await Deno.connect({ hostname: '127.0.0.1', port });
  await conn.write(new TextEncoder().encode('GET / HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: 192.0.2.9\r\nConnection: close\r\n\r\n'));
  const answer = await new Response(conn.readable).text();
  const { client, peer } = JSON.parse(answer.slice(answer.indexOf('{'))) as { client: number; peer: number };
  assertEquals(client, conn.localAddr.port);
  assert(peer !== client);

  const reading = new AbortController();
  const endless = await fetch(`http://127.0.0.1:${port}/endless`, { signal: reading.signal });
  await endless.body!.getReader().read();
  reading.abort();
  await gone.promise;

  const refused = await fetch(`http://127.0.0.1:${port}/file/a?mode=rw`);
  await refused.body?.cancel();
  stopping.abort();
  await front.ended();
  await server.finished;

  const failing = startFront({ hostname: '192.0.2.1', port: 1, signal: new AbortController().signal, connect: () => Promise.reject() });
  let why = '';
  await failing.listen(1).catch((error) => why = error.message);
  assert(why !== '', 'a front that cannot listen says why');
  await failing.ended();
});
