import { assertEquals, assertRejects } from '@std/assert';
import type { RegistryIf } from '../../types.ts';
import { QueueHandle } from '../queue-handle.ts';
import type { QueueEntryId, QueueIO, QueueResourceOptions, QueueStat } from '../types.ts';

const enc = new TextEncoder();

/** A backend handing out entries 1, 2, 3…, whose next `failures` acks and nacks fail with `error`. */
function flakyIO(failures: number, error: Error) {
  const calls: string[] = [];
  const state = { failures };
  let next = 1;
  const settle = (verb: string) => (id: QueueEntryId): Promise<void> => {
    calls.push(`${verb} ${id}`);
    return state.failures-- > 0 ? Promise.reject(error) : Promise.resolve();
  };
  const io: QueueIO = {
    append: (data) => {
      calls.push(`append ${JSON.stringify(data)}`);
      return Promise.resolve(2);
    },
    read: () => Promise.resolve({ id: next, data: { n: next++ }, routingKey: 'evt.test', createdAt: new Date() }),
    ack: settle('ack'),
    nack: settle('nack'),
  };
  return { io, calls, state };
}

/** An error the database answers with, and what is thrown while it is away. */
const refused = () => new Error('could not extend file');
const away = () => Object.assign(new Error('the database system is in recovery mode'), { code: '57P03' });

const entry = (bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes)).n;

function open(io: QueueIO, mode: 'r' | 'r+' = 'r+'): QueueHandle {
  const registry = {} as RegistryIf<QueueResourceOptions, QueueStat>;
  return new QueueHandle('q', {}, mode, registry, io);
}

Deno.test('a failed ack leaves the entry with the handle, so a nack still reaches it', async () => {
  const { io, calls } = flakyIO(1, refused());
  const handle = open(io);

  await handle.read(1);
  await assertRejects(() => handle.write(enc.encode('ack\n')), Error, 'could not extend');
  assertEquals(await handle.write(enc.encode('nack\n')), 0);
  assertEquals(calls, ['ack 1', 'nack 1']);

  await handle.close();
  assertEquals(calls, ['ack 1', 'nack 1']);
});

Deno.test('a failed nack leaves the entry for close to hand back', async () => {
  const { io, calls } = flakyIO(1, refused());
  const handle = open(io);

  await handle.read(1);
  await assertRejects(() => handle.write(enc.encode('nack\n')), Error, 'could not extend');
  await handle.close();
  assertEquals(calls, ['nack 1', 'nack 1']);
});

Deno.test('an ack waits out a backend that is away, and the next read gets the next entry', async () => {
  const { io, calls } = flakyIO(3, away());
  const handle = open(io);

  assertEquals(entry(await handle.read(1)), 1);
  await handle.write(enc.encode('ack\n'));
  assertEquals(calls, ['ack 1', 'ack 1', 'ack 1', 'ack 1']);
  assertEquals(entry(await handle.read(1)), 2);

  await handle.close();
});

Deno.test('an answer stops waiting for the backend once the signal of its read is aborted', async () => {
  const { io } = flakyIO(Infinity, away());
  const handle = open(io);
  const abort = new AbortController();

  await handle.read(1, abort.signal);
  const answer = assertRejects(() => handle.write(enc.encode('ack\n')), Error, 'recovery mode');
  abort.abort();
  await answer;
  assertEquals((await handle.read(1, abort.signal)).length, 0);

  await assertRejects(() => handle.close(), Error, 'recovery mode');
  assertEquals(handle.closed, true);
});

Deno.test('an answer stops waiting for the backend once the handle is closed', async () => {
  const { io } = flakyIO(Infinity, away());
  const handle = open(io);

  await handle.read(1);
  const answer = assertRejects(() => handle.write(enc.encode('ack\n')), Error, 'recovery mode');
  await assertRejects(() => handle.close(), Error, 'recovery mode');
  await answer;
});

Deno.test('a read after an ack and a nack that both failed gives the nack again, then goes on', async () => {
  const { io, calls, state } = flakyIO(3, refused());
  const handle = open(io);

  await handle.read(1);
  await assertRejects(() => handle.write(enc.encode('ack\n')));
  await assertRejects(() => handle.write(enc.encode('nack\n')));
  await assertRejects(() => handle.read(1), Error, 'could not extend');
  assertEquals(state.failures, 0);
  assertEquals(entry(await handle.read(1)), 2);
  assertEquals(calls, ['ack 1', 'nack 1', 'nack 1', 'nack 1']);

  await handle.close();
});

Deno.test('an entry whose ack fails as it is read is handed back by the next read', async () => {
  const { io, calls } = flakyIO(1, refused());
  const handle = open(io, 'r');

  await assertRejects(() => handle.read(1), Error, 'could not extend');
  assertEquals(entry(await handle.read(1)), 2);
  assertEquals(calls, ['ack 1', 'nack 1', 'ack 2']);

  await handle.close();
});

Deno.test('a read that waits for an answer ends when its signal is aborted', async () => {
  const { io } = flakyIO(0, refused());
  const handle = open(io);
  const abort = new AbortController();

  await handle.read(1, abort.signal);
  const waiting = handle.read(1, abort.signal);
  abort.abort();
  assertEquals((await waiting).length, 0);

  await handle.close();
});
