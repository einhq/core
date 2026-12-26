import { useLayoutEffect, useRef } from 'react';
import { GRAPH_CARD_WIDTH, GRAPH_PAD, graphBounds, type GraphBox } from '../lib/graph.ts';
import { centredOn, fitView } from '../lib/pan-zoom.ts';
import { usePanZoom } from './usePanZoom.ts';

/** The room left round the cards when they are fitted, clear of the panels' edges and handles. */
const FIT_MARGIN = 40;
/** A pressed element that is its own, not the drawing's to pan with. */
const OWN = '[data-pan-ignore]';

type GraphViewOptions = {
  /** Where every card stands. */
  cards: GraphBox[];
  /** How much of the box's left and right edges is under panels: fitting and placing use the rest. */
  insets?: { left: number; right: number };
  /** The least scale it is zoomed out or fitted to. */
  minScale?: number;
  /** The least scale it is first shown at: a graph too wide for the box at that opens at its left edge. */
  openScale?: number;
  /** It stands in a page that scrolls (`usePanZoom`): a finger moved up or down scrolls the page. */
  inPage?: boolean;
  /** A press on anything but an element marked `data-pan-ignore`. */
  onPressGround?: () => void;
};

/**
 * The view of a graph of cards, which `GraphCanvas` draws: dragged and zoomed as a map is
 * (`usePanZoom`), and first shown fitted.
 *
 * Cards may stand anywhere, below zero too: the drawing is the box round them and some room, and
 * when it grows to the left or up the view moves with it, so nothing on screen jumps.
 */
export const useGraphView = ({ cards, insets = { left: 0, right: 0 }, minScale = 0.25, openScale = 0, inPage = false, onPressGround }: GraphViewOptions) => {
  const bounds = graphBounds(cards);
  const content = { width: bounds.width, height: bounds.height };
  const panZoom = usePanZoom({
    content,
    minScale: () => minScale,
    inPage,
    ignore: (target) => target.closest(OWN) !== null,
    onPress: (target) => {
      if (!(target instanceof Element && target.closest(OWN))) onPressGround?.();
    },
  });
  const { size, view, setView } = panZoom;

  /** The cards as large as fits, no larger than full size: the drawing's room round them is for dragging, not fitting. */
  const fitted = () => {
    const room = { width: Math.max(size.width - insets.left - insets.right - FIT_MARGIN * 2, GRAPH_CARD_WIDTH), height: Math.max(size.height - FIT_MARGIN * 2, 64) };
    const fit = fitView({ width: content.width - GRAPH_PAD * 2, height: content.height - GRAPH_PAD * 2 }, room, minScale);
    return { ...fit, x: fit.x + insets.left + FIT_MARGIN - GRAPH_PAD * fit.scale, y: fit.y + FIT_MARGIN - GRAPH_PAD * fit.scale };
  };

  /** The whole graph, or at `openScale` what is at its left edge. */
  const opening = () => {
    const fit = fitted();
    if (fit.scale >= openScale) return fit;
    const height = content.height - GRAPH_PAD * 2;
    return { scale: openScale, x: insets.left + FIT_MARGIN - GRAPH_PAD * openScale, y: (size.height - height * openScale) / 2 - GRAPH_PAD * openScale };
  };

  // Placed once the box is measured.
  useLayoutEffect(() => {
    if (!view && size.width > 0 && size.height > 0) setView(opening(), fitted().scale >= openScale);
  }, [size, view]);

  // The drawing grew or shrank on the left or the top: the view follows, so the cards stay put.
  const origin = useRef({ x: bounds.x, y: bounds.y });
  useLayoutEffect(() => {
    const was = origin.current;
    origin.current = { x: bounds.x, y: bounds.y };
    const current = panZoom.current();
    if (!current || (was.x === bounds.x && was.y === bounds.y)) return;
    setView({ ...current, x: current.x + (bounds.x - was.x) * current.scale, y: current.y + (bounds.y - was.y) * current.scale });
  }, [bounds.x, bounds.y]);

  return {
    panZoom,
    content,
    insets,
    inPage,
    /** A place of the graph's in the drawing, whose top-left corner is not the graph's zero. */
    toLocal: (x: number, y: number) => ({ x: x - bounds.x, y: y - bounds.y }),
    /** Glide to the whole graph. */
    fit: () => panZoom.animateTo(fitted(), true),
    /** Glide to a card that is not wholly in view, as the keyboard reaches it. */
    reveal: (card: GraphBox) => {
      const current = panZoom.current();
      if (!current) return;
      const x = (card.x - bounds.x) * current.scale + current.x;
      const y = (card.y - bounds.y) * current.scale + current.y;
      if (x >= insets.left && y >= 0 && x + card.width * current.scale <= size.width - insets.right && y + card.height * current.scale <= size.height) return;
      panZoom.animateTo(centredOn({ x: card.x - bounds.x + card.width / 2, y: card.y - bounds.y + card.height / 2 }, current.scale, size));
    },
    /** The graph's place in the middle of what is in view, clear of the panels; undefined before it is shown. */
    middle: (): { x: number; y: number } | undefined => {
      const current = panZoom.current();
      if (!current || size.width === 0) return undefined;
      const across = insets.left + (size.width - insets.left - insets.right) / 2;
      return { x: (across - current.x) / current.scale + bounds.x, y: (size.height / 2 - current.y) / current.scale + bounds.y };
    },
    /** The graph's place of its outermost cards' top-left corner. */
    origin: { x: bounds.x + GRAPH_PAD, y: bounds.y + GRAPH_PAD },
  };
};

export type GraphView = ReturnType<typeof useGraphView>;
