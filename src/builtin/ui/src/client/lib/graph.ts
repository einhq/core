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
