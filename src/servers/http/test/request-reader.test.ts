/**
 * The front tells where each request on a connection starts, however its bytes are cut: past a body
 * of a given length or in chunks, one that connects to a socket node from the others, and passes
 * every byte on as it came. From an upgrade on, or a request that could be read two ways, the
 * connection is not told apart any more.
 */

import { assertEquals } from '@std/assert';
import { RequestReader } from '../front/request-reader.ts';

const text = (data: Uint8Array) => new TextDecoder('latin1').decode(data);

/** The requests `sent` is told apart as, given in pieces of `size` bytes: each with whether it connects to a socket node, and all its bytes. */
function read(sent: string, size: number): { socketNode: boolean; bytes: string }[] {
  const reader = new RequestReader();
  const requests: { socketNode: boolean; bytes: string }[] = [];
  const data = new TextEncoder().encode(sent);
  for (let at = 0; at < data.length; at += size) {
    for (const { bytes, request } of reader.read(data.slice(at, at + size))) {
      if (request) requests.push({ ...request, bytes: '' });
      requests.at(-1)!.bytes += text(bytes);
    }
  }
  return requests;
}

const GET = 'GET /file/a HTTP/1.1\r\nHost: x\r\n\r\n';
const SOCKET = 'GET /file/games/socket?mode=rw HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: WebSocket\r\n\r\n';
const SIZES = [1, 7, 4096];

Deno.test('requests are told apart past their bodies, whatever the pieces they come in', () => {
  const put = `PUT /file/a HTTP/1.1\r\nContent-Length: ${SOCKET.length}\r\n\r\n${SOCKET}`;
  const chunked = `POST /file/a HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n5;x=y\r\nGET /\r\n${SOCKET.length.toString(16)}\r\n${SOCKET}\r\n0\r\nTrailer: a\r\n\r\n`;
  for (const size of SIZES) {
    assertEquals(read(GET + put + chunked + GET + SOCKET + 'frames', size), [
      { socketNode: false, bytes: GET },
      { socketNode: false, bytes: put },
      { socketNode: false, bytes: chunked },
      { socketNode: false, bytes: GET },
      { socketNode: true, bytes: `${SOCKET}frames` },
    ]);
  }
});

Deno.test("only a WebSocket both ways on a node's path connects to a socket node", () => {
  for (const other of [SOCKET.replace('mode=rw', 'mode=r'), SOCKET.replace('/file/', '/__shell/'), SOCKET.replace('GET', 'POST'), SOCKET.replace('WebSocket', 'h2c')]) {
    assertEquals(read(other, 4096), [{ socketNode: false, bytes: other }]);
  }
});

Deno.test('what could be read two ways is one connection from there on', () => {
  const unsure = [
    'POST / HTTP/1.1\r\nContent-Length: 3\r\nTransfer-Encoding: chunked\r\n\r\n',
    'POST / HTTP/1.1\r\nContent-Length: 3\r\nContent-Length: 4\r\n\r\n',
    'POST / HTTP/1.1\r\nContent-Length: +3\r\n\r\n',
    'POST / HTTP/1.1\r\nTransfer-Encoding: gzip, chunked\r\n\r\n',
    'POST / HTTP/1.1\r\nTransfer-Encoding : chunked\r\n\r\n',
    'POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n',
    'GET / HTTP/1.1\nHost: x\n\n',
    'GET / HTTP/1.0\r\n\r\n',
    'PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n',
    `GET / HTTP/1.1\r\nX: ${'a'.repeat(70_000)}\r\n\r\n`,
  ];
  for (const first of unsure) {
    for (const size of SIZES) assertEquals(read(first + SOCKET, size), [{ socketNode: false, bytes: first + SOCKET }]);
  }
});

Deno.test('a head cut short is what is left over', () => {
  const reader = new RequestReader();
  assertEquals(reader.read(new TextEncoder().encode('GET / HT')), []);
  assertEquals(text(reader.rest()), 'GET / HT');
});
