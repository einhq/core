/**
 * When the pipeline definitions are read: reloads that overlap keep what the folder holds last, and the
 * sweep finds by itself a definition that went away.
 */

import { assertEquals } from '@std/assert';
import { PipelineEngine } from '../engine.ts';
import { PATIENCE_MS } from '../../../testing/patience.ts';
import type { PipelineDef } from '../types.ts';

const YAML = 'name: pair\ndescription: a definition\ntrigger:\n  on: test.fact\nsteps:\n  noop:\n    command: "true"\n';

Deno.test('a reload that listed the folder while a definition was being replaced does not drop it', async () => {
  let linked = true;
  const slow = Promise.withResolvers<void>();
  let listings = 0;
  const vfs = {
    // The first listing is taken while the definition is away, and is the last to be answered.
    async children() {
      const entries = linked ? [{ name: 'pair' }] : [];
      if (++listings === 1) await slow.promise;
      return entries;
    },
    open: () => Promise.resolve({ readable: new Blob([YAML]).stream(), close: () => Promise.resolve() }),
    ensure: () => Promise.resolve({}),
    exists: () => Promise.resolve(false),
  };
  const engine = new PipelineEngine(vfs as never, {} as never);
  const { definitions } = engine as unknown as { definitions: Map<string, PipelineDef> };

  linked = false;
  const during = engine.loadDefinitions();
  // Lets the first reload list the folder.
  await new Promise((resolve) => setTimeout(resolve, 0));
  linked = true;
  const after = engine.loadDefinitions();
  // Lets the second get as far as it can beside the first.
  await new Promise((resolve) => setTimeout(resolve, 20));
  slow.resolve();
  await Promise.all([during, after]);

  assertEquals([...definitions.keys()], ['pair']);
});

Deno.test('a definition that fails to be read stays as it was, and one never read is held', async () => {
  const names = ['pair', 'broken'];
  let failing = ['broken'];
  const vfs = {
    children: () => Promise.resolve(names.map((name) => ({ name, node: { props: {} } }))),
    open: (_access: unknown, path: string) => {
      const name = path.split('/').at(-1)!;
      if (failing.includes(name)) return Promise.reject(new Error('Connection terminated unexpectedly'));
      return Promise.resolve({ readable: new Blob([YAML.replace('pair', name)]).stream(), close: () => Promise.resolve() });
    },
    ensure: () => Promise.resolve({}),
    // Every file is there, and the queue is not.
    exists: (_access: unknown, path: string) => Promise.resolve(path.includes('/definitions/')),
    get: () => Promise.resolve({ props: {} }),
    query: () => Promise.resolve([]),
  };
  const engine = new PipelineEngine(vfs as never, {} as never);
  const { definitions } = engine as unknown as { definitions: Map<string, PipelineDef> };
  const away = () => [...(engine as unknown as { away: Set<string> }).away];

  await engine.loadDefinitions();
  assertEquals([[...definitions.keys()], away()], [['pair'], ['broken']]);
  failing = ['pair', 'broken'];
  await engine.loadDefinitions();
  assertEquals([[...definitions.keys()], away()], [['pair'], ['broken']]);
  failing = ['pair'];
  await engine.loadDefinitions();
  assertEquals([[...definitions.keys()].sort(), away()], [['broken', 'pair'], []]);
});

Deno.test('the sweep finds a definition that went away and one that is back, and reads none again otherwise', async () => {
  const names = ['unreadable', 'pair', 'other'];
  const missing = new Set<string>();
  let unreadable = false;
  let listings = 0;
  let looks = 0;
  const vfs = {
    children: () => (listings++, Promise.resolve(names.map((name) => ({ name })))),
    open: (_access: unknown, path: string) => {
      const name = path.split('/').at(-1)!;
      if (missing.has(name)) return Promise.reject(new Error('node not found'));
      return Promise.resolve({ readable: new Blob([YAML.replace('pair', name)]).stream(), close: () => Promise.resolve() });
    },
    ensure: () => Promise.resolve({}),
    exists: (_access: unknown, path: string, opts?: { follow?: boolean }) => {
      const name = path.split('/').at(-1)!;
      if (!path.includes('/definitions/')) return Promise.resolve(false);
      if (name === 'other' && opts?.follow === false) looks++;
      if (name === 'unreadable' && unreadable) return Promise.reject(new Error('Input/output error'));
      return Promise.resolve(opts?.follow === false || !missing.has(name));
    },
    get: () => Promise.resolve({ props: {} }),
    query: () => Promise.resolve([]),
  };
  const engine = new PipelineEngine(vfs as never, {} as never) as unknown as {
    away: Set<string>;
    running: boolean;
    stuckSweepMs: number;
    loadDefinitions(): Promise<void>;
    stuckSweepLoop(): Promise<void>;
    stop(): Promise<void>;
  };
  engine.stuckSweepMs = 5;
  const until = async (what: () => boolean) => {
    const start = Date.now();
    while (!what()) {
      if (Date.now() - start > PATIENCE_MS) throw new Error('timed out');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };

  await engine.loadDefinitions();
  engine.running = true;
  const sweep = engine.stuckSweepLoop();
  try {
    const seen = looks;
    await until(() => looks >= seen + 3);
    assertEquals([listings, [...engine.away]], [1, []]);
    // One that cannot be looked at does not hide the others.
    unreadable = true;
    missing.add('pair');
    await until(() => engine.away.has('pair'));
    assertEquals([...engine.away], ['pair']);
    missing.delete('pair');
    await until(() => engine.away.size === 0);
  } finally {
    await engine.stop();
    await sweep;
  }
});
