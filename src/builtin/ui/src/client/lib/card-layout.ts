/**
 * Geometry for a grid of uniform cards.
 *
 * The media grid packs rows from aspect ratios, so its layout is a fold over the
 * items. Cards are all the same shape, so theirs is arithmetic: a column count
 * from the width, one height for every card, and a row offset that is a
 * multiplication. That is what makes the whole grid measurable without touching
 * an item — a page can put its exact height in the document and mount only the
 * rows near the viewport.
 */

/**
 * Which optional lines of `EntityCard`'s text block a card draws. The title is
 * always there, and always reserved at its two-line clamp: whether a title
 * wraps depends on the font, which only the browser knows.
 */
export type CardTextParts = { date?: boolean; description?: boolean; badges?: boolean; actions?: boolean };

/**
 * `EntityCard`'s text block, part by part, as theme.css draws it (`.mrx-entity-card-text`): the space
 * over the title, one line of it, the line of facts, and what is kept under it all. On a card
 * narrower than `COMPACT_CARD` the text is smaller, as the same container query there has it.
 */
const TEXT = { top: 6, line: 20, facts: 18, bottom: 4 };
const COMPACT_TEXT = { top: 5, line: 18, facts: 17, bottom: 6 };
/** Over and under the text of a card whose words stand on a ground of its kind's colour. */
const GROUND = { top: 7, bottom: 9 };
const COMPACT_GROUND = { top: 6, bottom: 8 };
/** A row of badges, and one of buttons. */
const TEXT_BADGES = 22;
const TEXT_ACTIONS = 34;

/** The widest a card is with the smaller text. */
export const COMPACT_CARD = 132;

/**
 * Height of everything below the picture, for a card drawing these parts.
 *
 * A grid gives every card the same height, the height its fullest card needs,
 * which is what lets a row offset be computed rather than measured — so a grid
 * of names alone is not padded out to the height of a card with facts and
 * badges. A badge row that wraps is the one thing this cannot see; `CardGrid`
 * grows to fit a card that reports it overflows (`useCardFit`).
 */
export function posterTextHeight(parts: CardTextParts, { cardWidth = Infinity, ground = false }: { cardWidth?: number; ground?: boolean } = {}): number {
  const compact = cardWidth <= COMPACT_CARD;
  const { top, line, facts, bottom } = compact ? COMPACT_TEXT : TEXT;
  const edges = ground ? (compact ? COMPACT_GROUND : GROUND) : { top, bottom };
  return edges.top + 2 * line + (parts.date || parts.description ? facts : 0) + (parts.badges ? TEXT_BADGES : 0) + (parts.actions ? TEXT_ACTIONS : 0) +
    edges.bottom;
}

/** `posterTextHeight` of a card at its full text size, on no ground. */
export function cardTextHeight(parts: CardTextParts): number {
  return posterTextHeight(parts);
}

/** What a grid reserves when it cannot say what its cards hold: a title and a line of facts. */
export const CARD_TEXT_HEIGHT = cardTextHeight({ date: true, description: true });

/** Every part any of the items draws. Stops looking once all of them are in. */
export function textPartsOf<T>(items: readonly T[], partsOf: (item: T) => CardTextParts): CardTextParts {
  const union: CardTextParts = {};
  for (const item of items) {
    const parts = partsOf(item);
    if (parts.date) union.date = true;
    if (parts.description) union.description = true;
    if (parts.badges) union.badges = true;
    if (parts.actions) union.actions = true;
    if (union.date && union.description && union.badges && union.actions) break;
  }
  return union;
}

/** Gutter between cards. */
export const CARD_GAP = 16;

/** The gutter in a phone's grid, where three cards share the width. */
export const CARD_PHONE_GAP = 10;

/** Narrowest a card gets, and on a phone, whose grid is narrower than `PHONE_GRID`: three stand side by side there. */
const MIN_WIDTH = 150;
const PHONE_MIN_WIDTH = 100;
const PHONE_GRID = 480;

/**
 * The bounds of a card that is wide for its text. No grid of the kit's keeps to them; they are part
 * of what modules are lent (`@ein/ui/lib`) until the contract's next breaking version.
 */
export const CARD_MIN_WIDTH = 210;
export const CARD_MAX_COLUMNS = 6;
export const CARD_PHONE_MIN_WIDTH = 130;

export type CardLayout = {
  columns: number;
  /** Width of one card, the container width less gutters, split evenly. */
  cardWidth: number;
  /** Picture plus text block — the same for every card in the grid. */
  cardHeight: number;
  rows: number;
  /** Full height of the grid, which the page puts in the document. */
  height: number;
  /** Height of a card's picture alone. */
  pictureHeight: number;
  /** The gutter it was laid out with. */
  gap: number;
};

/** How many columns of at least `minWidth` fit; one when none does. */
export function columnsForWidth(width: number, minWidth = CARD_MIN_WIDTH, gap = CARD_GAP): number {
  if (!Number.isFinite(width) || width <= 0) return 1;
  return Math.max(1, Math.floor((width + gap) / (minWidth + gap)));
}

export type PosterLayoutOptions = {
  /** The picture's width over its height. */
  aspect?: number;
  /** How wide a card is to an ordinary one: 1.24 for a kind whose pictures are landscapes. */
  size?: number;
  /** The gutter; by the width when absent. */
  gap?: number;
  /** Height of everything below the picture, of a card this wide. */
  textHeight?: (cardWidth: number) => number;
  /** What a mounted card has reported it needs, which wins over the arithmetic when it is taller. */
  minCardHeight?: number;
};

/** The geometry of `count` cards in a grid `width` wide. */
export function posterLayout(
  count: number,
  width: number,
  { aspect = 1, size = 1, gap, textHeight = () => CARD_TEXT_HEIGHT, minCardHeight = 0 }: PosterLayoutOptions = {},
): CardLayout {
  const phone = width < PHONE_GRID;
  const gutter = gap ?? (phone ? CARD_PHONE_GAP : CARD_GAP);
  const columns = columnsForWidth(width, (phone ? PHONE_MIN_WIDTH : MIN_WIDTH) * size, gutter);
  const cardWidth = Math.max(0, (width - gutter * (columns - 1)) / columns);
  const pictureHeight = cardWidth / aspect;
  // Whole pixels: the grid paints its empty slots as a mask repeated once per row
  // (`CardGrid`), and a fractional row would drift from the cards over a long grid.
  const cardHeight = Math.ceil(Math.max(pictureHeight + textHeight(cardWidth), minCardHeight));
  const rows = Math.max(0, Math.ceil(count / columns));
  // No trailing gutter: n rows have n-1 gaps between them.
  const height = rows === 0 ? 0 : rows * cardHeight + (rows - 1) * gutter;

  return { columns, cardWidth, cardHeight, rows, height, pictureHeight, gap: gutter };
}

/** `posterLayout` of square pictures with a known gutter and text height. */
export function cardLayout(count: number, width: number, gap = CARD_GAP, textHeight = CARD_TEXT_HEIGHT, minCardHeight = 0): CardLayout {
  return posterLayout(count, width, { gap, textHeight: () => textHeight, minCardHeight });
}

/** Where a card sits, in the grid's own coordinates. */
export function cardPosition(index: number, layout: CardLayout, gap = CARD_GAP): { top: number; left: number } {
  const row = Math.floor(index / layout.columns);
  const column = index % layout.columns;
  return {
    top: row * (layout.cardHeight + gap),
    left: column * (layout.cardWidth + gap),
  };
}

/**
 * The half-open range of cards intersecting a vertical band.
 *
 * Rows are uniform, so this is division rather than a search. The band comes
 * from `useVerticalWindow` and already carries its overscan.
 */
export function cardRangeForVerticalWindow(
  count: number,
  layout: CardLayout,
  window: { top: number; bottom: number } | undefined,
  gap = CARD_GAP,
): { start: number; end: number } {
  if (count === 0 || layout.columns === 0) return { start: 0, end: 0 };
  // No window measured yet — the first pass mounts nothing rather than everything.
  if (!window) return { start: 0, end: 0 };

  const stride = layout.cardHeight + gap;
  if (stride <= 0) return { start: 0, end: count };

  const firstRow = Math.max(0, Math.floor(window.top / stride));
  const lastRow = Math.min(layout.rows - 1, Math.floor((window.bottom - 1) / stride));
  if (lastRow < firstRow) return { start: 0, end: 0 };

  return {
    start: firstRow * layout.columns,
    end: Math.min(count, (lastRow + 1) * layout.columns),
  };
}
