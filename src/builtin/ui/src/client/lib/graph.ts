/**
 * How a graph of cards joined by wires is drawn: the cards' size, the room round them and the
 * wires' curves. Pure, so the cards and the wires agree; `useGraphView` and the Graph components
 * draw with it.
 */

/** A card's place and size, in the drawing's own terms. */
export type GraphBox = { x: number; y: number; width: number; height: number };

export const GRAPH_CARD_WIDTH = 200;
/** How tall a card's coloured band is: its title's line and the padding above it. */
export const GRAPH_CARD_BAND = 32;
/** The same on a card whose title takes two lines. */
export const GRAPH_CARD_TALL_BAND = 44;
/** Room round the cards, so the drawing can be dragged past the outermost. */
export const GRAPH_PAD = 240;
/** What a drawing with no card on it yet is sized as. */
const EMPTY: GraphBox = { x: 0, y: 0, width: GRAPH_CARD_WIDTH, height: 64 };

/** The box round the cards, with `GRAPH_PAD` on every side. */
export const graphBounds = (cards: GraphBox[]): GraphBox => {
  const boxes = cards.length ? cards : [EMPTY];
  const x = Math.min(...boxes.map((box) => box.x)) - GRAPH_PAD;
  const y = Math.min(...boxes.map((box) => box.y)) - GRAPH_PAD;
  const right = Math.max(...boxes.map((box) => box.x + box.width)) + GRAPH_PAD;
  const bottom = Math.max(...boxes.map((box) => box.y + box.height)) + GRAPH_PAD;
  return { x, y, width: right - x, height: bottom - y };
};

/** A wire from one point to another, leaving and arriving level. */
export const wirePath = (x1: number, y1: number, x2: number, y2: number): string => {
  const dx = Math.max(40, Math.abs(x2 - x1) / 2);
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
};

/** The middle of `wirePath`'s curve: where a wire's label stands. */
export const wireMiddle = (x1: number, y1: number, x2: number, y2: number): { x: number; y: number } => {
  const dx = Math.max(40, Math.abs(x2 - x1) / 2);
  // A cubic Bézier at t = ½: (P0 + 3·P1 + 3·P2 + P3) / 8.
  return { x: (x1 + 3 * (x1 + dx) + 3 * (x2 - dx) + x2) / 8, y: (y1 + 3 * y1 + 3 * y2 + y2) / 8 };
};

/** A straight line from one point to another. */
export type GraphLine = { x1: number; y1: number; x2: number; y2: number };

/** How far from `box`'s middle, as a share of the way `dx`, `dy`, its edge is crossed. */
const edgeAt = (box: GraphBox, dx: number, dy: number): number => Math.min(box.width / 2 / Math.abs(dx || 1e-9), box.height / 2 / Math.abs(dy || 1e-9));

/**
 * The straight line joining two cards of any size, wherever they stand: along the line between
 * their middles, from the edge of one to the edge of the other. Undefined where nothing of it
 * would show, one card lying over the other.
 */
export const lineBetween = (from: GraphBox, to: GraphBox): GraphLine | undefined => {
  const [x1, y1] = [from.x + from.width / 2, from.y + from.height / 2];
  const [x2, y2] = [to.x + to.width / 2, to.y + to.height / 2];
  const [dx, dy] = [x2 - x1, y2 - y1];
  const [start, end] = [edgeAt(from, dx, dy), 1 - edgeAt(to, dx, dy)];
  if (start >= end) return undefined;
  return { x1: x1 + dx * start, y1: y1 + dy * start, x2: x1 + dx * end, y2: y1 + dy * end };
};

/** The path of a `GraphLine`, for `GraphWire`. */
export const linePath = ({ x1, y1, x2, y2 }: GraphLine): string => `M ${x1} ${y1} L ${x2} ${y2}`;

/** The arrowhead at the end of a `GraphLine`, as a path to fill; the line turned round has it at its start. */
export const arrowHead = ({ x1, y1, x2, y2 }: GraphLine, size = 12): string => {
  const length = Math.hypot(x2 - x1, y2 - y1) || 1;
  const [ux, uy] = [(x2 - x1) / length, (y2 - y1) / length];
  const [bx, by] = [x2 - ux * size, y2 - uy * size];
  const half = size * 0.45;
  return `M ${x2} ${y2} L ${bx - uy * half} ${by + ux * half} L ${bx + uy * half} ${by - ux * half} Z`;
};
