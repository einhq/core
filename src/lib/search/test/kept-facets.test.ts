/** Which announced changes drop a kept `search --facets` answer, and which leave it be. */

import { assert, assertFalse } from '@std/assert';
import { type KeptFacetsSpec, moves } from '../kept-facets.ts';
import type { Node } from '../../../vfs/node.ts';
import type { NodeEvent } from '../../../vfs/types.ts';
import { NOT_DERIVED } from '../filters.ts';

/** The Media feed's: every original with a capture time. */
const spec: KeptFacetsSpec = { where: [NOT_DERIVED, { ref: 'takenAtUtc', op: 'exists' }] };

const file = (attrs: Record<string, unknown>, mode = 0o644): Node => ({
  id: 'n1',
  type: 'file',
  props: { mode, uid: 1000, gid: 1000, count: 1, birthtime: { uid: 1000, timestamp: 0 }, changetime: { uid: 1000, timestamp: 0 }, modtime: { uid: 1000, timestamp: 0 } },
  attrs,
} as Node);

const photo = { mimetype: 'image/jpeg', takenAt: '2011-07-02T10:00:00', takenAtUtc: '2011-07-02T08:00:00Z', labels: ['sea'] };

const event = (type: NodeEvent['type'], node: Node, previousNode?: Node, path = '/pics/a.jpg', fromPath?: string): NodeEvent => ({
  id: 'e1',
  type,
  path,
  ...(fromPath !== undefined ? { fromPath } : {}),
  node,
  previousNode,
  timestamp: 0,
  uid: 1000,
});

Deno.test('kept facets: a counted picture added, removed or moved drops the answer', () => {
  for (const type of ['created', 'deleted', 'moved'] as const) assert(moves(spec, event(type, file(photo))));
});

Deno.test('kept facets: what a picture adds changing drops the answer', () => {
  assert(moves(spec, event('updated', file({ ...photo, takenAt: '2012-01-01T00:00:00' }), file(photo))));
  assert(moves(spec, event('updated', file({ ...photo, labels: ['sea', 'boat'] }), file(photo))));
  assert(moves(spec, event('updated', file({ ...photo, mimetype: 'video/mp4' }), file(photo))));
});

Deno.test('kept facets: who may read a node changing drops the answer', () => {
  assert(moves(spec, event('updated', file(photo, 0o600), file(photo))));
  assert(moves(spec, event('updated', file({}), file({}), '/etc/groups/family')));
});

Deno.test('kept facets: a directory moved or removed drops the answer', () => {
  const dir = { ...file({}), type: 'directory' } as Node;
  assert(moves(spec, event('moved', dir, undefined, '/pics')));
  assert(moves(spec, event('deleted', dir, undefined, '/pics')));
});

Deno.test('kept facets: a pipeline run or a scratch directory removed leaves the answer be, an upload does not', () => {
  const dir = { ...file({}), type: 'directory' } as Node;
  assertFalse(moves(spec, event('deleted', dir, undefined, '/var/pipelines/instances/01MA4ZZTS7RBE1ZEDQSXGGE9S6')));
  assertFalse(moves(spec, event('deleted', dir, undefined, '/tmp/work')));
  assert(moves(spec, event('deleted', dir, undefined, '/var/spool/uploads/01MA4ZZTS7RBE1ZEDQSXGGE9S6')));
  assert(moves(spec, event('moved', dir, undefined, '/archive/albums/a', '/tmp/a')));
});

Deno.test('kept facets: processing that writes other attrs leaves the answer be', () => {
  assertFalse(moves(spec, event('updated', file({ ...photo, faces: 3, takenAt: '2011-07-02T11:00:00' }), file(photo))));
  assertFalse(moves(spec, event('created', file({ ...photo, sourceId: 'n1', mimetype: 'image/webp' }), undefined, '/pics/a.jpg/still.webp')));
});

Deno.test('kept facets: a connection opened and closed leaves the answer be', () => {
  for (const type of ['tty', 'session']) {
    const node = { ...file({}), type } as Node;
    assertFalse(moves(spec, event('created', node, undefined, '/dev/pts/3')));
    assertFalse(moves(spec, event('updated', { ...node, props: { ...node.props, mode: 0o600 } }, node, '/dev/pts/3')));
    assertFalse(moves(spec, event('deleted', node, undefined, '/dev/pts/3')));
  }
});
