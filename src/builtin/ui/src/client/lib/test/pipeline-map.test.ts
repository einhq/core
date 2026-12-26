import type { PipelineSummary } from '@ein/api';
import { assertEquals } from '@std/assert';
import { chainOf, pipelineGraph } from '../pipeline-map.ts';

const pipeline = (name: string, on: string[], announces?: string[], rest: Partial<PipelineSummary> = {}): PipelineSummary => ({
  name,
  description: '',
  triggers: [{ on }],
  steps: ['run'],
  announces,
  ...rest,
});

const DEFINITIONS = [
  pipeline('checks', ['prints.made'], ['file.found']),
  pipeline('prints', ['file.read'], ['prints.made', 'nobody.waits']),
  pipeline('reader', ['file.found'], ['file.read'], { options: { entryPoint: true } }),
  pipeline('stray', [], undefined, { triggers: [{ event: 'updated', nodeType: 'file' }] }),
  { name: 'broken', description: '', triggers: [], steps: [], error: true },
];

Deno.test('map: every pipeline, what it waits for, and the facts something waits for', () => {
  const graph = pipelineGraph(DEFINITIONS, { column: 1, row: 1 });
  assertEquals(
    [...graph.nodes.keys()].sort(),
    [
      'event:updated:file',
      'fact:file.found',
      'fact:file.read',
      'fact:prints.made',
      'pipeline:broken',
      'pipeline:checks',
      'pipeline:prints',
      'pipeline:reader',
      'pipeline:stray',
    ],
  );
  const column = (id: string) => graph.nodes.get(id)!.pos[0];
  assertEquals(['fact:file.found', 'pipeline:reader', 'fact:file.read', 'pipeline:prints', 'fact:prints.made', 'pipeline:checks'].map(column), [0, 1, 2, 3, 4, 5]);
  assertEquals(graph.wires.filter((wire) => wire.loop), [{ from: 'pipeline:checks', to: 'fact:file.found', loop: true }]);
});

Deno.test('map: a chain is what leads to a card and what follows from it, a loop followed to its next card only', () => {
  const graph = pipelineGraph(DEFINITIONS, { column: 1, row: 1 });
  assertEquals(chainOf(graph, 'pipeline:stray'), new Set(['pipeline:stray', 'event:updated:file']));
  assertEquals([...chainOf(graph, 'fact:file.read')].sort(), [
    'fact:file.found',
    'fact:file.read',
    'fact:prints.made',
    'pipeline:checks',
    'pipeline:prints',
    'pipeline:reader',
  ]);
  assertEquals(chainOf(graph, 'pipeline:checks').has('fact:file.found'), true);
});
