/**
 * Places the nodes of a graph that have no place yet, left to right as its wires go: each in the
 * column after the furthest node wired into it, and in its column near the nodes that send to it.
 * Nodes that have a place keep it; the placed ones go below them.
 */

/** The width of a column and the height of a row. */
const COLUMN = 240;
const ROW = 110;

export type LayoutNode = { id: string; pos?: [number, number]; targets: string[] };

/**
 * The wires that close a circle, by the node they leave: followed from the nodes nothing is wired
 * into, after those of `first`, each leads back to a node already on the way to it.
 */
export const loopWires = (nodes: LayoutNode[], first: string[] = []): Map<string, Set<string>> => {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const sentTo = new Set(nodes.flatMap((node) => node.targets));
  const loops = new Map<string, Set<string>>();
  const state = new Map<string, 'open' | 'done'>();
  const follow = (id: string) => {
    state.set(id, 'open');
    for (const target of byId.get(id)!.targets) {
      if (!byId.has(target)) continue;
      const seen = state.get(target);
      if (seen === 'open') loops.set(id, (loops.get(id) ?? new Set()).add(target));
      else if (!seen) follow(target);
    }
    state.set(id, 'done');
  };
  const starts = [...first.filter((id) => byId.has(id)), ...nodes.filter((node) => !sentTo.has(node.id)).map((node) => node.id), ...byId.keys()];
  for (const id of starts) if (!state.has(id)) follow(id);
  return loops;
};

export type LayoutOptions = {
  /** The nodes the graph is read from (`loopWires`). `close` does not move them. */
  first?: string[];
  /** Puts any other node nothing is wired into just before the nearest node it sends to, not in the first column. */
  close?: boolean;
  /** The width of a column. */
  column?: number;
  /** The height of a row. */
  row?: number;
};

/** A place for each node without one, by id. A wire that closes a circle (`loopWires`) moves no node. */
export const placeNodes = (nodes: LayoutNode[], options: LayoutOptions = {}): Map<string, [number, number]> => {
  const { first, close, column: width = COLUMN, row: height = ROW } = options;
  const placed = new Map<string, [number, number]>();
  const open = nodes.filter((node) => !node.pos);
  if (!open.length) return placed;

  const byId = new Map(nodes.map((node) => [node.id, node]));
  const loops = loopWires(nodes, first);
  const senders = new Map<string, string[]>();
  for (const node of nodes) {
    for (const target of node.targets) {
      if (byId.has(target) && !loops.get(node.id)?.has(target)) senders.set(target, [...senders.get(target) ?? [], node.id]);
    }
  }

  const column = new Map<string, number>();
  const columnOf = (id: string): number => {
    const known = column.get(id);
    if (known !== undefined) return known;
    const from = senders.get(id) ?? [];
    const value = from.length ? Math.max(...from.map(columnOf)) + 1 : 0;
    column.set(id, value);
    return value;
  };
  for (const node of nodes) columnOf(node.id);
  if (close) {
    for (const node of nodes) {
      const to = node.targets.flatMap((target) => column.get(target) ?? []);
      if (!senders.has(node.id) && !first?.includes(node.id) && to.length) column.set(node.id, Math.max(0, Math.min(...to) - 1));
    }
  }

  const top = nodes.some((node) => node.pos) ? Math.max(...nodes.flatMap((node) => node.pos ? [node.pos[1]] : [])) + height * 1.5 : 0;
  const columns = new Map<number, LayoutNode[]>();
  for (const node of open) columns.set(column.get(node.id)!, [...columns.get(column.get(node.id)!) ?? [], node]);

  const yOf = (id: string): number | undefined => placed.get(id)?.[1] ?? byId.get(id)?.pos?.[1];
  for (const index of [...columns.keys()].sort((a, b) => a - b)) {
    const inColumn = columns.get(index)!;
    const order = inColumn.map((node, at) => {
      const ys = (senders.get(node.id) ?? []).map(yOf).filter((y): y is number => y !== undefined);
      return { node, key: ys.length ? ys.reduce((a, b) => a + b, 0) / ys.length : Infinity, at };
    }).sort((a, b) => (a.key === b.key ? a.at - b.at : a.key - b.key));
    order.forEach(({ node }, row) => placed.set(node.id, [index * width, top + row * height]));
  }
  return placed;
};
