/**
 * A node's socket URL is the page's own host, over `ws:` or `wss:`, its path encoded, its mode and
 * ticket in the query.
 */

import { assertEquals } from '@std/assert';
import { nodeSocketUrl } from '../node-socket.ts';

Deno.test('nodeSocketUrl', () => {
  assertEquals(nodeSocketUrl('/groups/club/board', 'w', {}, { protocol: 'https:', host: 'ein.example' }), 'wss://ein.example/file/groups/club/board?mode=w');
  assertEquals(nodeSocketUrl('/tmp/a b#1', 'r', {}, { protocol: 'http:', host: 'ein.local:8080' }), 'ws://ein.local:8080/file/tmp/a%20b%231?mode=r');
  assertEquals(
    nodeSocketUrl('/dev/cam/main.jpg', 'r', { ticket: 't&1' }, { protocol: 'http:', host: 'ein.local' }),
    'ws://ein.local/file/dev/cam/main.jpg?mode=r&ticket=t%261',
  );
});
