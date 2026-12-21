/**
 * Where every card in a family tree goes.
 *
 * Pure geometry over the graph `person-graph` returns, kept out of the component
 * for the same reason `justified-layout.ts` is: a layout that cannot be asserted
 * on is a layout nobody can tell is broken. "Do two cards overlap" and "is a
 * child centred under its parents" are questions about numbers, and a screenshot
 * answers neither.
 *
 * The shape it draws is the one people expect from a family tree: generations as
 * rows, the person in the middle, ancestors above and descendants below, and a
 * couple side by side as one block their children hang from.
 *
 * It is a layered drawing, laid out whole every time the graph changes, so
 * whatever was expanded — ancestors, their other children, cousins — takes its
 * place among the rest instead of being hung beside it. Rows are generations;
 * each row's couples are put in the order that crosses the fewest lines
 * (`orderRows`), and then given the x that best centres every couple over their
 * children and every child under their parents without two touching
 * (`placeRows`).
 */

/**
 * One person as the tree draws them. The kit's own view of a family graph, so the tree is a
 * display part any page can hand a graph to, `person-graph`'s answer among them.
 */
export type FamilyNode = {
  path: string;
  name: string;
  fullname?: string;
  gender?: string;
  born?: string;
  died?: string;
  /** How sure `born` and `died` are: `about`, `before` or `after` that date; absent when exact. */
  bornQualifier?: 'about' | 'before' | 'after';
  diedQualifier?: 'about' | 'before' | 'after';
  /** Drawn parents — always a subset of `parentCount`. */
  parents: string[];
  /** The parents who are not blood parents, by path: `foster`, `adoptive` or `step`. */
  parentKinds?: Record<string, string>;
  children: string[];
  partners: FamilyPartner[];
  /** Every parent, including the ones outside the slice. */
  parentCount: number;
  childCount: number;
};

/** One partner tie. */
type FamilyPartner = { path: string; kind?: string; from?: string; to?: string };

export type FamilyGraph = { root: string; nodes: Record<string, FamilyNode> };

export const CARD_WIDTH = 188;
/** The portrait is a square this tall at the card's left edge. */
export const CARD_HEIGHT = 64;
/** Between two partners inside one couple: room for the bar and the years written over and under it. */
const COUPLE_GAP = 40;
/** Between neighbouring couples on the same row — wider than a couple's own gap, so a pair still reads as a pair. */
const UNIT_GAP = 48;
/** Vertical distance between one row's top and the next. */
const ROW_HEIGHT = CARD_HEIGHT + 72;
/**
 * How far below the parents their couple bar runs, and above the children their sibling bar: clear
 * of the expand bulges on the cards' edges, with a trunk between the two.
 */
const BAR_DROP = 24;
/** Between two lanes of bars in one gap, when two families' bars would otherwise run along one line. */
const LANE_GAP = 10;
/** How far apart two bars in one lane stay, end to end. */
const LANE_CLEARANCE = 12;
/** How far apart the drops into one child are, when the child hangs from two families on one row. */
const DROP_SPREAD = 10;
/** Most rounds of nudging couples apart where two families' bars overlap at their ends. */
const NUDGE_ROUNDS = 8;
/** The widest overlap nudging parts: one wider is two families' bars crossing, which lanes keep apart. */
const MAX_TANGLE = CARD_WIDTH / 2;
/** The furthest a couple is nudged from where its ties want it. */
const MAX_NUDGE = CARD_WIDTH;
/** Margin around the whole drawing, so the outermost cards are not flush to the edge. */
const PADDING = 24;

type FamilyCard = {
  path: string;
  x: number;
  y: number;
  /** 0 is the person the tree is drawn for; negative is upward. */
  generation: number;
};

/**
 * The lines from one set of parents to their children on one row, drawn the way a family chart
 * draws them: a stem down from the middle of each parent's card to a couple bar between them, one
 * trunk down from the bar's middle to a sibling bar, and a drop from that into each child. A lone
 * parent has no couple bar, and their trunk starts at their own card. Drawn as one, a family's
 * lines meet at T-junctions instead of each line turning on its own and running across the others.
 */
export type FamilyLines = {
  key: string;
  /** The middle of each parent's card, left to right. */
  parents: number[];
  /** The parents' bottom edge. */
  fromY: number;
  /** Where the couple bar runs, with two parents or more. */
  coupleY?: number;
  /** Where the trunk comes down: between the parents, or under the only one. */
  trunkX: number;
  siblingY: number;
  /** The middle of each child's card, left to right. */
  children: number[];
  /** The children's top edge. */
  toY: number;
  /** Who the lines join: the parents, then the children. */
  people: string[];
  /** What the parents are to the children when not their blood parents: `foster`, `adoptive` or `step`. */
  kind?: string;
};

/** The bar joining two partners, and the years the partnership ran: `from` over it, `to` under it. */
type UnionEdge = { key: string; x1: number; x2: number; y: number; from?: string; to?: string };

type FamilyLayout = {
  cards: FamilyCard[];
  byPath: Record<string, FamilyCard>;
  families: FamilyLines[];
  unions: UnionEdge[];
  width: number;
  height: number;
};

/** Rounds of reordering a drawing's rows before it settles for the order with the fewest crossings. */
const ORDER_ROUNDS = 24;
/** Most rounds of placing the rows, and the largest move in pixels at which a round counts as settled. */
const PLACE_ROUNDS = 400;
const SETTLED = 0.01;
/** How strongly a couple with no ties on the rows next to it stays where it is. */
const LOOSE = 0.001;

/** A person and the partners drawn beside them — the block children hang from. */
type Unit = {
  key: string;
  members: string[];
  generation: number;
  width: number;
  /** Left edge, filled in by the placement. */
  x: number;
  /** The units one row up holding a member's parent, and one row down holding a member's child. */
  parents: Unit[];
  children: Unit[];
};

const unitWidth = (members: number): number => members * CARD_WIDTH + (members - 1) * COUPLE_GAP;

/** How far right of its unit's left edge a member's card's middle is. */
const memberOffset = (unit: Unit, path: string): number => unit.members.indexOf(path) * (CARD_WIDTH + COUPLE_GAP) + CARD_WIDTH / 2;

/**
 * Which row each person sits on.
 *
 * Breadth-first from the person the tree is about, so someone reachable by two
 * routes — cousins who married, an ancestor who is also an in-law — lands on the
 * row of the shortest one and stays there. Any other rule would need a person to
 * be in two rows at once.
 */
function generations(graph: FamilyGraph): Map<string, number> {
  const generation = new Map<string, number>([[graph.root, 0]]);
  let frontier = [graph.root];

  while (frontier.length > 0) {
    const next: string[] = [];
    for (const path of frontier) {
      const node = graph.nodes[path];
      if (!node) continue;
      const own = generation.get(path)!;

      const step = (neighbour: string, delta: number) => {
        if (!graph.nodes[neighbour] || generation.has(neighbour)) return;
        generation.set(neighbour, own + delta);
        next.push(neighbour);
      };

      for (const parent of node.parents) step(parent, -1);
      for (const child of node.children) step(child, 1);
      for (const partner of node.partners) step(partner.path, 0);
    }
    frontier = next;
  }

  // Anything the walk never reached has no relation to the person the tree is
  // about, so no row is more right than any other; it gets theirs, at the end
  // of it. Without this such a node has no generation at all and is
  // dropped from the drawing entirely.
  for (const path of Object.keys(graph.nodes)) {
    if (!generation.has(path)) generation.set(path, 0);
  }

  return generation;
}

/**
 * Couples: everyone on a row tied to one another by partnership, as one block. The person with
 * the most partners stands in the middle with half of them either side, and a partner's own other
 * partner beyond them, so every two people a bar joins stand side by side. Built root-first, then
 * by path, so the layout is reproducible.
 */
function buildUnits(graph: FamilyGraph, generation: Map<string, number>): { units: Unit[]; unitOf: Map<string, Unit> } {
  const unitOf = new Map<string, Unit>();
  const units: Unit[] = [];

  // A tie counts from either end, so a half-written relation still joins the
  // two. A partner on another row is somebody's parent or child as well, and
  // that tie is the one that decides where they are drawn.
  const ties = new Map<string, Set<string>>();
  const tie = (a: string, b: string) => {
    if (a === b || !graph.nodes[b] || generation.get(a) !== generation.get(b)) return;
    for (const [from, to] of [[a, b], [b, a]]) {
      const set = ties.get(from) ?? new Set<string>();
      set.add(to);
      ties.set(from, set);
    }
  };
  for (const [path, node] of Object.entries(graph.nodes)) {
    for (const partner of node.partners) tie(path, partner.path);
  }
  const tiesOf = (path: string) => [...(ties.get(path) ?? [])].sort();

  const order = [graph.root, ...Object.keys(graph.nodes).filter((path) => path !== graph.root).sort()];
  for (const path of order) {
    if (unitOf.has(path) || !graph.nodes[path]) continue;
    const own = generation.get(path);
    if (own === undefined) continue;

    const block = [path];
    for (let i = 0; i < block.length; i++) {
      for (const other of tiesOf(block[i])) {
        if (!block.includes(other) && !unitOf.has(other)) block.push(other);
      }
    }
    const centre = block.reduce((best, other) => (tiesOf(other).length > tiesOf(best).length ? other : best));

    const left: string[] = [];
    const right: string[] = [];
    const side = new Map<string, 'left' | 'right'>();
    const placed = new Set([centre]);
    const first = tiesOf(centre).filter((other) => block.includes(other));
    first.forEach((other, i) => side.set(other, i < Math.floor(first.length / 2) ? 'left' : 'right'));
    const queue = [...first];
    for (const other of first) placed.add(other);
    while (queue.length > 0) {
      const next = queue.shift()!;
      if (side.get(next) === 'left') left.unshift(next);
      else right.push(next);
      for (const beyond of tiesOf(next)) {
        if (placed.has(beyond) || !block.includes(beyond)) continue;
        placed.add(beyond);
        side.set(beyond, side.get(next)!);
        queue.push(beyond);
      }
    }
    const members = [...left, centre, ...right];

    const unit: Unit = { key: path, members, generation: own, width: unitWidth(members.length), x: 0, parents: [], children: [] };
    for (const member of members) unitOf.set(member, unit);
    units.push(unit);
  }

  return { units, unitOf };
}

/** Ties between units: a member's parent one row up. A parent on any other row is not drawn as descent. */
function connect(units: Unit[], unitOf: Map<string, Unit>, graph: FamilyGraph): void {
  for (const unit of units) {
    for (const member of unit.members) {
      for (const parent of graph.nodes[member]?.parents ?? []) {
        const above = unitOf.get(parent);
        if (!above || above.generation !== unit.generation - 1 || unit.parents.includes(above)) continue;
        unit.parents.push(above);
        above.children.push(unit);
      }
    }
  }
}

/**
 * The units of each row in drawing order, top row first.
 *
 * A first order comes depth-first from the person the tree is about, which keeps every family's
 * children together and in the order they were born. The classic barycentre sweeps then move each
 * unit, down the rows and up again, towards the middle of the units it is tied to on the row
 * before, and the order with the fewest crossing ties wins. A unit with no ties that way keeps
 * its place, and those with equal pulls keep their order, so siblings stay in birth order.
 */
function orderRows(rootUnit: Unit, units: Unit[], graph: FamilyGraph): Unit[][] {
  // The member somebody is the child in is the one whose birth orders the unit among its siblings.
  const born = (unit: Unit): string => {
    const child = unit.members.find((member) => (graph.nodes[member]?.parents.length ?? 0) > 0) ?? unit.members[0];
    return graph.nodes[child]?.born ?? '\uffff';
  };
  const byBirth = (a: Unit, b: Unit) => born(a).localeCompare(born(b)) || a.key.localeCompare(b.key);

  const byRow = new Map<number, Unit[]>();
  const seen = new Set<Unit>();
  const visit = (unit: Unit) => {
    if (seen.has(unit)) return;
    seen.add(unit);
    byRow.set(unit.generation, [...(byRow.get(unit.generation) ?? []), unit]);
    for (const child of [...unit.children].sort(byBirth)) visit(child);
    for (const parent of unit.parents) visit(parent);
  };
  visit(rootUnit);
  for (const unit of units) visit(unit);

  const rows = [...byRow.keys()].sort((a, b) => a - b).map((generation) => byRow.get(generation)!);
  const index = new Map<Unit, number>();
  const reindex = (row: Unit[]) => row.forEach((unit, i) => index.set(unit, i));
  rows.forEach(reindex);

  const crossings = (): number => {
    let count = 0;
    for (const row of rows) {
      const ties = row.flatMap((unit) => unit.children.map((child) => [index.get(unit)!, index.get(child)!] as const));
      for (let i = 0; i < ties.length; i++) {
        for (let j = i + 1; j < ties.length; j++) {
          if ((ties[i][0] - ties[j][0]) * (ties[i][1] - ties[j][1]) < 0) count++;
        }
      }
    }
    return count;
  };

  const sweep = (row: Unit[], ties: (unit: Unit) => Unit[]) => {
    const pulls = row.map((unit, i) => {
      const others = ties(unit);
      return { unit, i, at: others.length > 0 ? others.reduce((sum, other) => sum + index.get(other)!, 0) / others.length : null };
    });
    const moving = pulls.filter((pull) => pull.at !== null).sort((a, b) => a.at! - b.at! || a.i - b.i);
    let next = 0;
    pulls.forEach((pull, i) => {
      if (pull.at !== null) row[i] = moving[next++].unit;
    });
    reindex(row);
  };

  let best = rows.map((row) => [...row]);
  let fewest = crossings();
  for (let round = 0; round < ORDER_ROUNDS && fewest > 0; round++) {
    for (let r = 1; r < rows.length; r++) sweep(rows[r], (unit) => unit.parents);
    for (let r = rows.length - 2; r >= 0; r--) sweep(rows[r], (unit) => unit.children);
    const now = crossings();
    if (now < fewest) {
      fewest = now;
      best = rows.map((row) => [...row]);
    }
  }
  return best;
}

/**
 * Every unit's x, keeping each row in the order given.
 *
 * A unit is pulled to where its ties want it: each member who is somebody's child under the
 * middle of their parents, and the parents of each child over that child, moved by its `nudge`.
 * Each row then takes the positions nearest those wishes that keep its order with a gap between
 * neighbours — isotonic regression once every unit is shifted by the room the ones before it need, solved by pooling
 * adjacent violators. Sweeping down the rows and up again until nothing moves is coordinate
 * descent on one convex sum of squares, so it settles on one balanced drawing.
 */
function placeRows(rows: Unit[][], unitOf: Map<string, Unit>, graph: FamilyGraph, nudge: ReadonlyMap<Unit, number>): void {
  /** A person's parents drawn one row up, as their cards' middles. */
  const parentsAbove = (path: string, generation: number): number[] =>
    (graph.nodes[path]?.parents ?? []).flatMap((parent) => {
      const unit = unitOf.get(parent);
      return unit && unit.generation === generation - 1 ? [unit.x + memberOffset(unit, parent)] : [];
    });
  const trunk = (xs: number[]) => (Math.min(...xs) + Math.max(...xs)) / 2;

  const wish = (unit: Unit): { x: number; weight: number } => {
    let sum = 0;
    let weight = 0;
    for (const member of unit.members) {
      const above = parentsAbove(member, unit.generation);
      if (above.length === 0) continue;
      sum += trunk(above) - memberOffset(unit, member);
      weight++;
    }
    const seen = new Set<string>();
    for (const member of unit.members) {
      for (const child of graph.nodes[member]?.children ?? []) {
        const below = unitOf.get(child);
        if (!below || below.generation !== unit.generation + 1 || seen.has(child)) continue;
        seen.add(child);
        const mine = (graph.nodes[child]?.parents ?? []).filter((parent) => unitOf.get(parent) === unit);
        const offset = trunk(mine.map((parent) => memberOffset(unit, parent)));
        sum += below.x + memberOffset(below, child) - offset;
        weight++;
      }
    }
    return weight > 0 ? { x: sum / weight + (nudge.get(unit) ?? 0), weight } : { x: unit.x, weight: LOOSE };
  };

  const settle = (row: Unit[]): number => {
    const room: number[] = [];
    let used = 0;
    for (const unit of row) {
      room.push(used);
      used += unit.width + UNIT_GAP;
    }
    const blocks: { sum: number; weight: number; count: number }[] = [];
    row.forEach((unit, i) => {
      const { x, weight } = wish(unit);
      blocks.push({ sum: (x - room[i]) * weight, weight, count: 1 });
      while (blocks.length > 1) {
        const last = blocks[blocks.length - 1];
        const before = blocks[blocks.length - 2];
        if (before.sum / before.weight <= last.sum / last.weight) break;
        blocks.pop();
        before.sum += last.sum;
        before.weight += last.weight;
        before.count += last.count;
      }
    });
    let moved = 0;
    let i = 0;
    for (const block of blocks) {
      for (let k = 0; k < block.count; k++, i++) {
        const x = block.sum / block.weight + room[i];
        moved = Math.max(moved, Math.abs(x - row[i].x));
        row[i].x = x;
      }
    }
    return moved;
  };

  for (let round = 0; round < PLACE_ROUNDS; round++) {
    let moved = 0;
    for (const row of rows) moved = Math.max(moved, settle(row));
    for (const row of [...rows].reverse()) moved = Math.max(moved, settle(row));
    if (moved < SETTLED) break;
  }
}

/**
 * A couple drawn the other way round when that brings their cards nearer their own parents: a
 * daughter-in-law whose parents are drawn stands on their side of her husband, not across him.
 * Reversed whole, so partners who stood side by side still do.
 */
function faceParents(units: Unit[], unitOf: Map<string, Unit>, graph: FamilyGraph): boolean {
  const reach = (unit: Unit): number =>
    unit.members.reduce((sum, member) => {
      const above = (graph.nodes[member]?.parents ?? []).flatMap((parent) => {
        const owner = unitOf.get(parent);
        return owner && owner.generation === unit.generation - 1 ? [owner.x + memberOffset(owner, parent)] : [];
      });
      if (above.length === 0) return sum;
      return sum + Math.abs(unit.x + memberOffset(unit, member) - (Math.min(...above) + Math.max(...above)) / 2);
    }, 0);

  let turned = false;
  for (const unit of units) {
    if (unit.members.length < 2) continue;
    const before = reach(unit);
    unit.members.reverse();
    if (reach(unit) < before - 1) turned = true;
    else unit.members.reverse();
  }
  return turned;
}

/**
 * The union bars inside each couple, and what the relation says about them.
 *
 * A bar is drawn only where the two adjacent people really are partners. With
 * three in a block — somebody whose two partners are both on screen — the
 * outer two are each partners of the middle one and not of each other, and a bar
 * between them would assert a relationship that does not exist.
 */
function unionEdges(units: Unit[], graph: FamilyGraph, y: (generation: number) => number): UnionEdge[] {
  const edges: UnionEdge[] = [];

  for (const unit of units) {
    for (let i = 0; i + 1 < unit.members.length; i++) {
      const left = unit.members[i];
      const right = unit.members[i + 1];
      // Either direction: the pair is stored on both people, but a half-written
      // relation should still draw rather than silently vanish.
      const tie = graph.nodes[left]?.partners.find((partner) => partner.path === right) ??
        graph.nodes[right]?.partners.find((partner) => partner.path === left);
      if (!tie) continue;

      edges.push({
        key: `${left}~${right}`,
        x1: unit.x + i * (CARD_WIDTH + COUPLE_GAP) + CARD_WIDTH,
        x2: unit.x + (i + 1) * (CARD_WIDTH + COUPLE_GAP),
        y: y(unit.generation) + CARD_HEIGHT / 2,
        ...(tie.from ? { from: tie.from.slice(0, 4), ...(tie.to ? { to: tie.to.slice(0, 4) } : {}) } : {}),
      });
    }
  }

  return edges;
}

/** A family's lines before the rows have their heights: who they join, and where across. */
type FamilyShape = {
  key: string;
  parents: FamilyCard[];
  children: FamilyCard[];
  /** Where the line drops into each child: its card's middle, or beside it when two families do. */
  drops: number[];
  kind?: string;
  /** The lane of its couple bar below the parents' row, and of its sibling bar above the children's. */
  coupleLane: number;
  siblingLane: number;
};

/**
 * The families: the children on a row grouped by which of their parents are drawn on one row above
 * them, and by what those parents are to them. A child whose parents are on two different rows
 * belongs to a family on each, and one with a mother and two foster parents to two families on one
 * row: their blood parent's, and their foster parents'.
 */
function familyShapes(graph: FamilyGraph, cards: Map<string, FamilyCard>): FamilyShape[] {
  const families = new Map<string, FamilyShape>();

  for (const card of cards.values()) {
    const node = graph.nodes[card.path];
    if (!node) continue;
    const byRow = new Map<string, { parents: FamilyCard[]; kind?: string }>();
    for (const parent of node.parents) {
      const from = cards.get(parent);
      // A child drawn on or above its parent's row is not descent as this
      // chart reads it — it is the same tie seen from the other end, and
      // drawing it would put a line through the row between them.
      if (!from || from.generation >= card.generation) continue;
      const kind = node.parentKinds?.[parent];
      const group = `${from.generation}:${kind ?? ''}`;
      const held = byRow.get(group);
      if (held) held.parents.push(from);
      else byRow.set(group, { parents: [from], ...(kind ? { kind } : {}) });
    }
    for (const { parents, kind } of byRow.values()) {
      parents.sort((a, b) => a.x - b.x);
      const key = `${parents.map((parent) => parent.path).join('+')}>${card.generation}${kind ? `:${kind}` : ''}`;
      const family = families.get(key);
      if (family) family.children.push(card);
      else families.set(key, { key, parents, children: [card], drops: [], ...(kind ? { kind } : {}), coupleLane: 0, siblingLane: 0 });
    }
  }
  for (const family of families.values()) {
    family.children.sort((a, b) => a.x - b.x);
    family.drops = family.children.map(middleOf);
  }

  // A child hanging from two families on one row takes a drop from each side by side, the family
  // whose trunk is further left on the left, so the two never run down one line.
  const into = new Map<string, FamilyShape[]>();
  for (const family of families.values()) {
    for (const child of family.children) into.set(child.path, [...(into.get(child.path) ?? []), family]);
  }
  for (const [path, held] of into) {
    if (held.length < 2) continue;
    held.sort((a, b) => trunkOf(a) - trunkOf(b) || a.key.localeCompare(b.key));
    held.forEach((family, i) => {
      const at = family.children.findIndex((child) => child.path === path);
      family.drops[at] += (i - (held.length - 1) / 2) * DROP_SPREAD;
    });
  }
  return [...families.values()];
}

const middleOf = (card: FamilyCard): number => card.x + CARD_WIDTH / 2;
const trunkOf = (family: FamilyShape): number => (middleOf(family.parents[0]) + middleOf(family.parents[family.parents.length - 1])) / 2;

/** How far across a bar runs, `null` for none: a lone parent's couple bar, a sibling bar of no length. */
type Span = { left: number; right: number };
const spanOf = (xs: number[]): Span | null => {
  const left = Math.min(...xs);
  const right = Math.max(...xs);
  return right - left >= 1 ? { left, right } : null;
};
const coupleSpan = (family: FamilyShape): Span | null => family.parents.length > 1 ? spanOf(family.parents.map(middleOf)) : null;
const siblingSpan = (family: FamilyShape): Span | null => spanOf([trunkOf(family), ...family.drops]);
const within = (x: number, span: Span): boolean => x > span.left - LANE_CLEARANCE && x < span.right + LANE_CLEARANCE;

/**
 * Bars of one level into lanes, so two families' bars never run along one line: each takes the
 * first lane where it clears every bar already there by `LANE_CLEARANCE`, left to right. Returns
 * the lanes, lane 0 first.
 */
function intoLanes<T>(bars: { item: T; span: Span }[], set: (item: T, lane: number) => void): Lane<T>[] {
  const lanes: Lane<T>[] = [];
  for (const bar of [...bars].sort((a, b) => a.span.left - b.span.left || a.span.right - b.span.right)) {
    let lane = lanes.find((held) => held.every((other) => bar.span.left >= other.span.right + LANE_CLEARANCE || other.span.left >= bar.span.right + LANE_CLEARANCE));
    if (!lane) lanes.push(lane = []);
    lane.push(bar);
  }
  lanes.forEach((lane, i) => lane.forEach((bar) => set(bar.item, i)));
  return lanes;
}
type Lane<T> = { item: T; span: Span }[];

/**
 * The sibling bars above one row, in lanes, ordered for the fewest crossings: lane 0 is nearest the
 * children, and a family's trunk comes down through every lane above its own, its drops through
 * every lane below. Whole lanes trade places while that crosses fewer bars.
 */
function siblingLanes(families: FamilyShape[]): number {
  const bars = families.flatMap((family) => {
    const span = siblingSpan(family);
    return span ? [{ item: family, span }] : [];
  });
  const lanes = intoLanes(bars, () => {});
  const crossings = (order: Lane<FamilyShape>[]): number => {
    let count = 0;
    order.forEach((lane, i) =>
      lane.forEach(({ item }) => {
        order.forEach((other, j) => {
          if (j === i) return;
          const xs = j > i ? [trunkOf(item)] : item.drops;
          for (const { span } of other) count += xs.filter((x) => within(x, span)).length;
        });
      })
    );
    return count;
  };
  for (let better = true; better;) {
    better = false;
    for (let i = 0; i + 1 < lanes.length; i++) {
      const swapped = [...lanes];
      [swapped[i], swapped[i + 1]] = [swapped[i + 1], swapped[i]];
      if (crossings(swapped) < crossings(lanes)) {
        [lanes[i], lanes[i + 1]] = [lanes[i + 1], lanes[i]];
        better = true;
      }
    }
  }
  lanes.forEach((lane, i) => lane.forEach(({ item }) => item.siblingLane = i));
  return lanes.length;
}

/**
 * Where two families' sibling bars above one row overlap at their ends, by no more than
 * `MAX_TANGLE`, and the nudges that would part them: the couples holding the two families' children
 * apart, half the overlap each, or, when one couple holds both, that couple towards the trunk that
 * reaches over its other member. `tangle` is the overlap in all, how well a placement did.
 */
function tangles(families: FamilyShape[], unitOf: Map<string, Unit>): { nudge: Map<Unit, number>; tangle: number } {
  const nudge = new Map<Unit, number>();
  let tangle = 0;

  const gaps = new Map<number, { family: FamilyShape; span: Span }[]>();
  for (const family of families) {
    const span = siblingSpan(family);
    if (!span) continue;
    const generation = family.children[0].generation;
    gaps.set(generation, [...(gaps.get(generation) ?? []), { family, span }]);
  }
  for (const bars of gaps.values()) {
    bars.sort((a, b) => a.span.left - b.span.left || a.span.right - b.span.right);
    for (let i = 0; i < bars.length; i++) {
      for (let j = i + 1; j < bars.length; j++) {
        const left = bars[i];
        const right = bars[j];
        const need = left.span.right + LANE_CLEARANCE - right.span.left;
        if (need <= 0 || need > MAX_TANGLE) continue;
        // Two families into one child meet there whatever the spacing; children between each
        // other's no spacing parts either.
        if (left.family.children.some((child) => right.family.children.includes(child))) continue;
        if (Math.max(...left.family.drops) >= Math.min(...right.family.drops)) continue;
        tangle += need;
        const last = unitOf.get(left.family.children[left.family.children.length - 1].path)!;
        const first = unitOf.get(right.family.children[0].path)!;
        if (last !== first) {
          nudge.set(last, (nudge.get(last) ?? 0) - need / 2);
          nudge.set(first, (nudge.get(first) ?? 0) + need / 2);
        } else if (trunkOf(left.family) > Math.max(...left.family.drops)) nudge.set(last, need);
        else if (trunkOf(right.family) < Math.min(...right.family.drops)) nudge.set(last, -need);
      }
    }
  }
  return { nudge, tangle };
}

/** Every unit's members as cards at their unit's x, on no row height yet. */
function cardsOf(units: Unit[]): Map<string, FamilyCard> {
  const cards = new Map<string, FamilyCard>();
  for (const unit of units) {
    unit.members.forEach((path, index) => {
      cards.set(path, { path, x: unit.x + index * (CARD_WIDTH + COUPLE_GAP), y: 0, generation: unit.generation });
    });
  }
  return cards;
}

/** The families' lines, once every row has its height. */
function familyLines(families: FamilyShape[], y: (generation: number) => number): FamilyLines[] {
  return families.map((family) => {
    const { key, parents, children, kind } = family;
    const xs = parents.map(middleOf);
    const fromY = y(parents[0].generation) + CARD_HEIGHT;
    const toY = y(children[0].generation);
    return {
      key,
      parents: xs,
      fromY,
      ...(xs.length > 1 ? { coupleY: fromY + BAR_DROP + family.coupleLane * LANE_GAP } : {}),
      trunkX: trunkOf(family),
      siblingY: toY - BAR_DROP - family.siblingLane * LANE_GAP,
      children: family.drops,
      toY,
      people: [...parents, ...children].map((card) => card.path),
      ...(kind ? { kind } : {}),
    };
  });
}

/** The graph with only the people `keep` names, and their ties to one another. */
function only(graph: FamilyGraph, keep: ReadonlySet<string>): FamilyGraph {
  const nodes: Record<string, FamilyNode> = {};
  for (const [path, node] of Object.entries(graph.nodes)) {
    if (!keep.has(path)) continue;
    nodes[path] = {
      ...node,
      parents: node.parents.filter((parent) => keep.has(parent)),
      children: node.children.filter((child) => keep.has(child)),
      partners: node.partners.filter((partner) => keep.has(partner.path)),
    };
  }
  return { root: graph.root, nodes };
}

/**
 * Lay out a family graph.
 *
 * Given `keep`, only those people are drawn, each on the row the whole graph puts them, so a
 * generation left out leaves its neighbours where they were and the rows close up over it. The
 * person the tree is about may be left out too.
 *
 * Coordinates start at 0 and the returned `width`/`height` are the drawing's
 * own, padding included — the caller sizes its canvas from them rather than
 * guessing.
 */
export function layoutFamily(whole: FamilyGraph, keep?: ReadonlySet<string>): FamilyLayout {
  const empty: FamilyLayout = { cards: [], byPath: {}, families: [], unions: [], width: 0, height: 0 };
  if (!whole.nodes[whole.root]) return empty;

  const generation = generations(whole);
  const graph = keep ? only(whole, keep) : whole;
  const { units, unitOf } = buildUnits(graph, generation);
  if (units.length === 0) return empty;
  // The person's own couple leads the order; left out, the one nearest their row does.
  const rootUnit = unitOf.get(graph.root) ??
    units.reduce((best, unit) => (Math.abs(unit.generation) < Math.abs(best.generation) ? unit : best));

  connect(units, unitOf, graph);
  const order = orderRows(rootUnit, units, graph);
  const nudge = new Map<Unit, number>();
  placeRows(order, unitOf, graph, nudge);
  if (faceParents(units, unitOf, graph)) placeRows(order, unitOf, graph, nudge);

  // Lanes keep bars that overlap apart, but two that overlap only at their ends read as one tangle:
  // the couples under them are nudged apart, round by round, and the placement that tangles least
  // is kept.
  const measure = () => tangles(familyShapes(graph, cardsOf(units)), unitOf);
  let best = { tangle: measure().tangle, xs: units.map((unit) => unit.x) };
  for (let round = 0; round < NUDGE_ROUNDS && best.tangle > 0; round++) {
    let moved = false;
    for (const [unit, by] of measure().nudge) {
      const was = nudge.get(unit) ?? 0;
      const next = Math.max(-MAX_NUDGE, Math.min(MAX_NUDGE, was + by));
      if (next === was) continue;
      nudge.set(unit, next);
      moved = true;
    }
    if (!moved) break;
    placeRows(order, unitOf, graph, nudge);
    const { tangle } = measure();
    if (tangle < best.tangle) best = { tangle, xs: units.map((unit) => unit.x) };
  }
  units.forEach((unit, i) => unit.x = best.xs[i]);

  // The placement has no origin of its own: everything moves so the leftmost
  // card starts at the padding.
  const originX = Math.min(...units.map((unit) => unit.x)) - PADDING;

  for (const unit of units) unit.x -= originX;
  const cards = cardsOf(units);

  // Each gap between two rows is as tall as the lanes its families' bars take: couple bars below
  // the row above, sibling bars over the row below.
  const families = familyShapes(graph, cards);
  const rows = [...new Set(units.map((unit) => unit.generation))].sort((a, b) => a - b);
  const extra = new Map<number, number>();
  for (const row of rows) {
    const below = families.filter((family) => family.parents[0].generation === row);
    const couples = intoLanes(
      below.flatMap((family) => {
        const span = coupleSpan(family);
        return span ? [{ item: family, span }] : [];
      }),
      (family, lane) => family.coupleLane = lane,
    ).length;
    const next = rows[rows.indexOf(row) + 1];
    const siblings = siblingLanes(families.filter((family) => family.children[0].generation === next));
    extra.set(row, (Math.max(couples, 1) - 1 + Math.max(siblings, 1) - 1) * LANE_GAP);
  }
  const top = new Map<number, number>();
  let at = PADDING;
  for (const row of rows) {
    top.set(row, at);
    at += ROW_HEIGHT + (extra.get(row) ?? 0);
  }
  const y = (row: number) => top.get(row)!;
  for (const card of cards.values()) card.y = y(card.generation);

  const width = Math.max(...units.map((unit) => unit.x + unit.width)) + PADDING;
  const height = y(rows[rows.length - 1]) + CARD_HEIGHT + PADDING;

  return {
    cards: [...cards.values()],
    byPath: Object.fromEntries(cards),
    families: familyLines(families, y),
    unions: unionEdges(units, graph, y),
    width,
    height,
  };
}
