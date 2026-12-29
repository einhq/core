import { Box } from '@mantine/core';
import { type ReactNode, type Ref, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { type CardLayout, cardPosition, cardRangeForVerticalWindow, type CardTextParts, posterLayout, posterTextHeight, textPartsOf } from '../../lib/card-layout.ts';
import { useElementWidth } from '../../hooks/useElementWidth.ts';
import { useVerticalWindow } from '../../hooks/useVerticalWindow.ts';
import { CardFitProvider } from './cardFit.ts';
import { EntityCardSkeleton } from '../EntityCard/EntityCard.tsx';
import { useCardLook } from '../EntityCard/cardLook.tsx';

export type CardGridProps<T> = {
  items: readonly T[];
  /** Stable identity per item — the key, and what a re-render keys off. */
  itemKey: (item: T, index: number) => string;
  /** Draws one card. It is given the exact box to fill, so it need not measure. */
  children: (item: T, index: number) => ReactNode;
  /** The gutter between cards; narrower on a phone when absent. */
  gap?: number;
  /**
   * What an item's card draws below its title. The grid reserves the height of
   * the fullest card among its items, so a grid of names alone is not padded to
   * the height of a card with facts and badges. Omitted, it reserves a line of
   * facts, which nearly every card has, if only once it has mounted.
   */
  textParts?: (item: T) => CardTextParts;
  /**
   * Called with the grid's row geometry whenever it changes, for a caller that
   * needs to map a position back to a scroll offset — the time rail does.
   */
  onGeometry?: (geometry: { columns: number; cardHeight: number; gap: number; height: number }) => void;
  /**
   * Skeleton cards laid out after the items — a page that is still to come, so a
   * fast scroll lands on the grid's structure instead of its end.
   */
  placeholders?: number;
  /**
   * Attached to a box spanning the placeholder rows, mounted whatever the window
   * shows — where an infinite-scroll sentinel goes, so a scroll that jumps past the
   * first placeholder row still reaches it.
   */
  placeholderRef?: Ref<HTMLDivElement>;
};

const NAME_AND_FACTS: CardTextParts = { description: true };

/**
 * A windowed grid of uniform cards, as many beside each other as the width has room for. Their
 * pictures' shape and the ground they stand on are the page's (`CardLookProvider`).
 *
 * The grid keeps its full height in the document and mounts only the rows near
 * the viewport, so a page of five thousand albums costs the DOM of a screenful.
 * That is the same bargain `MediaGrid` makes — and the same
 * {@link useVerticalWindow} drives both — but the geometry here is arithmetic
 * rather than a packing pass, because every card is the same size.
 *
 * Cards are absolutely positioned rather than laid out by CSS grid: the row
 * offsets have to exist as numbers anyway for the windowing, and computing them
 * twice is how the two drift apart.
 */
export function CardGrid<T>({ items, itemKey, children, gap: asked, textParts, onGeometry, placeholders = 0, placeholderRef }: CardGridProps<T>) {
  const { aspect, size, kinds } = useCardLook();
  const ground = kinds !== 'none';
  const [widthRef, width] = useElementWidth<HTMLDivElement>();
  const gridRef = useRef<HTMLDivElement | null>(null);
  const ref = useCallback((node: HTMLDivElement | null) => {
    gridRef.current = node;
    widthRef(node);
  }, [widthRef]);

  const parts = useMemo(() => (textParts ? textPartsOf(items, textParts) : NAME_AND_FACTS), [items, textParts]);
  const textHeight = useCallback((cardWidth: number) => posterTextHeight(parts, { cardWidth, ground }), [parts, ground]);

  // The tallest a mounted card has said it needs (`useCardFit`). Kept against the
  // width and the reserve it was measured at: a different width wraps differently,
  // and a different reserve is a different starting point.
  const fitKey = `${width}:${JSON.stringify(parts)}`;
  const [fitted, setFitted] = useState({ key: '', height: 0 });
  const minCardHeight = fitted.key === fitKey ? fitted.height : 0;
  const reportFit = useCallback((naturalHeight: number) => {
    const height = Math.ceil(naturalHeight);
    setFitted((previous) => (previous.key === fitKey && previous.height >= height ? previous : { key: fitKey, height }));
  }, [fitKey]);

  const count = items.length + placeholders;
  const layout = useMemo(() => posterLayout(count, width, { aspect, size, gap: asked, textHeight, minCardHeight }), [
    count,
    width,
    aspect,
    size,
    asked,
    textHeight,
    minCardHeight,
  ]);
  const { gap } = layout;
  useKeepRowsInPlace(gridRef, layout.cardHeight, width, gap);
  const window = useVerticalWindow(gridRef, layout.height);
  const range = useMemo(() => cardRangeForVerticalWindow(count, layout, window, gap), [count, layout, window, gap]);

  // A slot is what stays of a card with its words gone: its picture, or all of its ground.
  const slotHeight = ground ? layout.cardHeight : layout.pictureHeight;
  const slotMask = useMemo(() => slotMaskFor(layout, width, slotHeight), [layout, width, slotHeight]);

  const geometryRef = useRef('');
  const signature = `${layout.columns}:${layout.cardHeight}:${gap}:${layout.height}`;
  if (onGeometry && geometryRef.current !== signature && width > 0) {
    geometryRef.current = signature;
    onGeometry({ columns: layout.columns, cardHeight: layout.cardHeight, gap, height: layout.height });
  }

  return (
    <CardFitProvider value={reportFit}>
      <Box ref={ref} pos='relative' style={{ height: layout.height }}>
        {
          /* Every slot, drawn by the compositor rather than by React. Rows are only
            mounted once a fast scroll slows, and a phone fling is fast all the way,
            so without this it crosses an empty grid. Cards mount on top of it. */
        }
        {slotMask && slotLayers(count, layout, width).map((layer) => (
          <Box
            key={layer.top}
            aria-hidden
            pos='absolute'
            style={{
              top: layer.top,
              left: 0,
              width: layer.width,
              height: layer.height,
              background: 'var(--mrx-surface-raised)',
              maskImage: slotMask,
              WebkitMaskImage: slotMask,
              maskSize: `${width}px ${layout.cardHeight + gap}px`,
              WebkitMaskSize: `${width}px ${layout.cardHeight + gap}px`,
              maskRepeat: 'repeat-y',
              WebkitMaskRepeat: 'repeat-y',
              pointerEvents: 'none',
            }}
          />
        ))}
        {Array.from({ length: range.end - range.start }, (_, offset) => {
          const index = range.start + offset;
          const item = index < items.length ? items[index] : undefined;
          const { top, left } = cardPosition(index, layout, gap);
          return (
            <Box
              key={item === undefined ? `placeholder:${index}` : itemKey(item, index)}
              pos='absolute'
              style={{
                top,
                left,
                width: layout.cardWidth,
                height: layout.cardHeight,
              }}
            >
              {item === undefined ? <EntityCardSkeleton /> : children(item, index)}
            </Box>
          );
        })}
        {placeholders > 0 && (
          <Box
            ref={placeholderRef}
            aria-hidden
            pos='absolute'
            style={{ top: cardPosition(items.length, layout, gap).top, left: 0, right: 0, bottom: 0, pointerEvents: 'none' }}
          />
        )}
      </Box>
    </CardFitProvider>
  );
}

/** A picture's corner radius, which theme.css gives `.mrx-entity-card-picture`. */
const SLOT_RADIUS = 8;

/**
 * One row of slots as a CSS mask, repeated down the grid. Laid out
 * at the grid's own width so the columns are exact; only rows repeat, and those
 * are whole pixels (`posterLayout`).
 */
function slotMaskFor({ columns, cardWidth, cardHeight, gap }: CardLayout, width: number, slotHeight: number): string | undefined {
  if (cardWidth <= 0 || slotHeight <= 0) return undefined;
  const rects = Array.from(
    { length: columns },
    (_, column) => `<rect x='${column * (cardWidth + gap)}' width='${cardWidth}' height='${slotHeight}' rx='${SLOT_RADIUS}'/>`,
  ).join('');
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${width} ${cardHeight + gap}' preserveAspectRatio='none'>${rects}</svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

/**
 * Where the slot mask is drawn: the full rows, then the last row cut to the
 * cards it holds, so no slot is painted past the final card.
 */
function slotLayers(count: number, { columns, cardWidth, cardHeight, gap }: CardLayout, width: number): { top: number; width: number; height: number }[] {
  const stride = cardHeight + gap;
  const fullRows = Math.floor(count / columns);
  const rest = count % columns;
  const layers = [];
  if (fullRows > 0) layers.push({ top: 0, width, height: fullRows * stride - gap });
  if (rest > 0) layers.push({ top: fullRows * stride, width: rest * (cardWidth + gap) - gap, height: cardHeight });
  return layers;
}

/**
 * Holds the rows on screen still when every card grows.
 *
 * A card that reports it needs more height grows all of them, and every row
 * above the viewport pushes the rows under it down by the difference — a jump
 * of a screen or more, far down a long grid. Scrolling by the same amount keeps
 * what the reader is looking at where it was. A width change is a new layout
 * altogether, and not compensated.
 */
function useKeepRowsInPlace(gridRef: { current: HTMLElement | null }, cardHeight: number, width: number, gap: number) {
  const previous = useRef({ cardHeight, width });

  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = { cardHeight, width };
    const grid = gridRef.current;
    if (!grid || before.width !== width || cardHeight <= before.cardHeight) return;

    const above = -grid.getBoundingClientRect().top;
    if (above <= 0) return;
    const rowsAbove = Math.floor(above / (before.cardHeight + gap));
    if (rowsAbove > 0) scrollParentOf(grid).scrollBy(0, rowsAbove * (cardHeight - before.cardHeight));
  }, [gridRef, cardHeight, width, gap]);
}

/** The nearest ancestor that scrolls vertically, or the window. */
function scrollParentOf(node: HTMLElement): { scrollBy: (x: number, y: number) => void } {
  for (let parent = node.parentElement; parent; parent = parent.parentElement) {
    const { overflowY } = getComputedStyle(parent);
    if ((overflowY === 'auto' || overflowY === 'scroll') && parent.scrollHeight > parent.clientHeight) return parent;
  }
  return globalThis;
}
