import { assertEquals } from '@std/assert';
import {
  CARD_GAP,
  CARD_PHONE_GAP,
  CARD_TEXT_HEIGHT,
  cardLayout,
  cardPosition,
  cardRangeForVerticalWindow,
  cardTextHeight,
  columnsForWidth,
  COMPACT_CARD,
  posterLayout,
  posterTextHeight,
  textPartsOf,
} from '../card-layout.ts';

Deno.test('columns fit the width without letting a card get too narrow', () => {
  assertEquals(columnsForWidth(0), 1);
  // 150 + 16 + 150 = 316
  assertEquals(columnsForWidth(316, 150), 2);
  assertEquals(columnsForWidth(315, 150), 1);
  assertEquals(columnsForWidth(1650, 150), 10);
});

Deno.test('a phone has three cards side by side, closer together', () => {
  // 390px and 360px screens, 15px padding each side.
  for (const width of [360, 330]) {
    const layout = posterLayout(10, width);
    assertEquals([layout.columns, layout.gap], [3, CARD_PHONE_GAP]);
  }
  // 320px: two, rather than three nobody can read under.
  assertEquals(posterLayout(10, 290).columns, 2);
  // A kind with landscapes has two.
  assertEquals(posterLayout(10, 360, { size: 1.24 }).columns, 2);
});

Deno.test("a picture has its kind's shape, and a kind of wide pictures wider cards", () => {
  const squares = posterLayout(10, 1650);
  assertEquals([squares.columns, squares.gap], [10, CARD_GAP]);
  assertEquals(squares.pictureHeight, squares.cardWidth);
  const portraits = posterLayout(10, 1650, { aspect: 4 / 5 });
  assertEquals(Math.round(portraits.pictureHeight), Math.round(portraits.cardWidth * 1.25));
  const landscapes = posterLayout(10, 1650, { aspect: 4 / 3, size: 1.24 });
  assertEquals(landscapes.columns, 8);
  assertEquals(landscapes.cardHeight, Math.ceil(landscapes.cardWidth * 3 / 4 + CARD_TEXT_HEIGHT));
});

Deno.test('cards divide the width evenly, with gaps only between them', () => {
  const layout = cardLayout(10, 1000);
  assertEquals(layout.columns, 6);
  // 1000 - 5 gaps of 16 = 920, over 6 columns
  assertEquals(Math.round(layout.cardWidth * 6), 920);
  assertEquals(layout.rows, 2);
  // Two rows of card height plus the gap between them.
  assertEquals(layout.height, 2 * layout.cardHeight + CARD_GAP);
});

Deno.test('an empty grid has no rows and no height', () => {
  const layout = cardLayout(0, 1000);
  assertEquals(layout.rows, 0);
  assertEquals(layout.height, 0);
  assertEquals(cardRangeForVerticalWindow(0, layout, { top: 0, bottom: 800 }), { start: 0, end: 0 });
});

Deno.test('a card sits at its row and column offset', () => {
  const layout = cardLayout(20, 1000);
  assertEquals(cardPosition(0, layout), { top: 0, left: 0 });
  assertEquals(cardPosition(1, layout), { top: 0, left: layout.cardWidth + CARD_GAP });
  assertEquals(cardPosition(6, layout), { top: layout.cardHeight + CARD_GAP, left: 0 });
  assertEquals(cardPosition(13, layout).top, 2 * (layout.cardHeight + CARD_GAP));
});

Deno.test('the window selects whole rows, and nothing before it is measured', () => {
  const layout = cardLayout(100, 1000);
  const stride = layout.cardHeight + CARD_GAP;

  // The first pass has no window: mount nothing rather than all 100.
  assertEquals(cardRangeForVerticalWindow(100, layout, undefined), { start: 0, end: 0 });

  // A band inside the first row takes exactly that row.
  assertEquals(cardRangeForVerticalWindow(100, layout, { top: 0, bottom: 1 }), { start: 0, end: 6 });

  // A band starting inside row 2 and ending inside row 4 covers rows 2..4.
  const window = { top: stride * 2 + 5, bottom: stride * 4 + 5 };
  assertEquals(cardRangeForVerticalWindow(100, layout, window), { start: 12, end: 30 });
});

Deno.test('the last row is partial and never runs past the item count', () => {
  const layout = cardLayout(10, 1000);
  const range = cardRangeForVerticalWindow(10, layout, { top: 0, bottom: layout.height });
  assertEquals(range, { start: 0, end: 10 });
});

Deno.test('a band past the end of the grid selects nothing', () => {
  const layout = cardLayout(10, 1000);
  const past = { top: layout.height + 500, bottom: layout.height + 1500 };
  assertEquals(cardRangeForVerticalWindow(10, layout, past), { start: 0, end: 0 });
});

Deno.test('a card reserves only the lines it draws', () => {
  const titleOnly = cardTextHeight({});
  // 6 above the title, two 20px title lines, 4 under it.
  assertEquals(titleOnly, 50);
  // A date and a description share the one line of facts.
  assertEquals(cardTextHeight({ date: true }), titleOnly + 18);
  assertEquals(cardTextHeight({ date: true, description: true }), CARD_TEXT_HEIGHT);
  assertEquals(cardTextHeight({ badges: true, actions: true }), titleOnly + 22 + 34);
});

Deno.test('a narrow card has smaller text, and a ground more room around it', () => {
  const parts = { description: true };
  assertEquals(posterTextHeight(parts, { cardWidth: COMPACT_CARD + 1 }), CARD_TEXT_HEIGHT);
  assertEquals(posterTextHeight(parts, { cardWidth: COMPACT_CARD }), 5 + 2 * 18 + 17 + 6);
  assertEquals(posterTextHeight(parts, { ground: true }), 7 + 2 * 20 + 18 + 9);
});

Deno.test('a grid reserves what its fullest card draws', () => {
  const people = [{ fullname: '' }, { fullname: 'Anna Maria Andersson' }, { fullname: '' }];
  assertEquals(textPartsOf(people, (person) => ({ description: Boolean(person.fullname) })), { description: true });
  assertEquals(textPartsOf([], () => ({ badges: true })), {});
});

Deno.test('a reported height grows every card, and only grows', () => {
  const reserved = cardLayout(10, 1000, CARD_GAP, cardTextHeight({}));
  const grown = cardLayout(10, 1000, CARD_GAP, cardTextHeight({}), reserved.cardHeight + 20);
  assertEquals(grown.cardHeight, reserved.cardHeight + 20);
  assertEquals(grown.height, 2 * grown.cardHeight + CARD_GAP);
  assertEquals(cardLayout(10, 1000, CARD_GAP, cardTextHeight({}), 10).cardHeight, reserved.cardHeight);
});

Deno.test('a card is a whole number of pixels tall, so a repeated row does not drift', () => {
  for (const width of [375, 1000, 1337.5]) assertEquals(Number.isInteger(posterLayout(10, width, { aspect: 4 / 5 }).cardHeight), true);
});
