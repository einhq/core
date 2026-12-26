import { type LayoutNode, loopWires, type PipelineSummary, placeNodes } from '@ein/api';

/**
 * The pipelines as one graph: each fact or raw event a pipeline waits for wired to it, and each
 * pipeline to the facts its definition says follow from it. Pure; `PipelineMap` draws it.
 */

export type MapNode = {
  id: string;
  /** What it is: a fact (`media.file.discovered`), a raw event (`updated file`) or a pipeline. */
  kind: 'fact' | 'event' | 'pipeline';
  name: string;
  pos: [number, number];
};

/** `loop` marks a wire that leads back to a card on the way to it. */
type MapWire = { from: string; to: string; loop: boolean };

type PipelineGraph = { nodes: Map<string, MapNode>; wires: MapWire[] };

const factId = (type: string) => `fact:${type}`;
const pipelineId = (name: string) => `pipeline:${name}`;

/**
 * The map of `definitions`, read from the entry point's own fact. A fact that is announced and that
 * no pipeline waits for leads nowhere, so it is left out.
 */
export const pipelineGraph = (definitions: PipelineSummary[], size: { column: number; row: number }): PipelineGraph => {
  const nodes = new Map<string, Omit<MapNode, 'pos'>>();
  const targets = new Map<string, Set<string>>();
  const add = (node: Omit<MapNode, 'pos'>) => {
    if (!nodes.has(node.id)) nodes.set(node.id, node);
    return node.id;
  };
  const wire = (from: string, to: string) => targets.set(from, (targets.get(from) ?? new Set()).add(to));

  const first: string[] = [];
  for (const def of definitions) {
    const pipeline = add({ id: pipelineId(def.name), kind: 'pipeline', name: def.name });
    for (const { on, event, nodeType } of def.triggers) {
      const starts = on
        ? on.map((type) => add({ id: factId(type), kind: 'fact', name: type }))
        : [add({ id: `event:${event}:${nodeType}`, kind: 'event', name: `${event} ${nodeType}` })];
      for (const start of starts) wire(start, pipeline);
      if (def.options?.entryPoint) first.push(...starts);
    }
  }
  for (const def of definitions) {
    for (const type of def.announces ?? []) if (nodes.has(factId(type))) wire(pipelineId(def.name), factId(type));
  }

  const graph: LayoutNode[] = [...nodes.keys()].map((id) => ({ id, targets: [...targets.get(id) ?? []] }));
  const loops = loopWires(graph, first);
  const places = placeNodes(graph, { first, close: true, ...size });
  return {
    nodes: new Map([...nodes].map(([id, node]) => [id, { ...node, pos: places.get(id)! }])),
    wires: graph.flatMap(({ id, targets }) => targets.map((to) => ({ from: id, to, loop: loops.get(id)?.has(to) ?? false }))),
  };
};

/**
 * The cards that lead to `id` and those that follow from it, itself included. A loop is followed no
 * further than its next card, since round it everything leads to everything.
 */
export const chainOf = ({ wires }: PipelineGraph, id: string): Set<string> => {
  const chain = new Set([id]);
  for (const [near, far] of [['from', 'to'], ['to', 'from']] as const) {
    const seen = new Set([id]);
    const open = [id];
    for (let at = open.pop(); at !== undefined; at = open.pop()) {
      for (const wire of wires) {
        if (wire[near] !== at || wire.loop || seen.has(wire[far])) continue;
        seen.add(wire[far]);
        open.push(wire[far]);
      }
    }
    for (const each of seen) chain.add(each);
    for (const wire of wires) if (wire.loop && wire[near] === id) chain.add(wire[far]);
  }
  return chain;
};
