/** Reloads of the pipeline definitions that overlap: what the folder holds last is what stays loaded. */

import { assertEquals } from '@std/assert';
import { PipelineEngine } from '../engine.ts';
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
