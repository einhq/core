import { ActionIcon, Box, Group, Loader, Modal, RangeSlider, Stack, Text, TextInput, Tooltip } from '@mantine/core';
import { PageLoader } from '../Layout/PageLoader.tsx';
import { IconArrowsMoveVertical, IconFocusCentered, IconFold, IconMaximize, IconSearch, IconX, IconZoomScan } from '@tabler/icons-react';
import { type ReactNode, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { familyYears, livedWithin, nameMatches } from '../../lib/family-find.ts';
import { CARD_HEIGHT, CARD_WIDTH, type FamilyGraph, type FamilyLines, type FamilyNode, layoutFamily } from '../../lib/family-layout.ts';
import { HatGround } from '../EntityDetail/HatGround.tsx';
import { type FamilyDirection, FamilyTreeCard } from './FamilyTreeCard.tsx';
import { useBackCloses } from '../Surface/Dialog.tsx';
import { usePanZoom } from '../../hooks/usePanZoom.ts';
import { centredOn, clampView, fitScale, fitView, MIN_FIT_SCALE, type PanZoomSize, sameView } from '../../lib/pan-zoom.ts';

/** How tall the drawing's box gets inline. Tall enough for five rows at full zoom. */
const MAX_VIEWPORT_HEIGHT = 620;
/** Short enough for one row of cards, tall enough for the controls standing in its corner. */
const MIN_VIEWPORT_HEIGHT = 180;
/** The inline box's border, which `border-box` takes out of the height it is given. */
const VIEWPORT_BORDER = 2;
const CORNER_RADIUS = 10;
/** How wide a family's lines are to the pointer, wider than they are drawn. */
const LINE_HIT_WIDTH = 12;
/** A lit family's lines and the outline of its people's cards. */
const LIT = 'var(--mantine-color-marine-4)';
/** A family's lines: the dimmed text colour at 55 %, over the drawing's ground. */
const LINE = 'color-mix(in srgb, var(--mantine-color-dimmed) 55%, var(--mrx-surface-base))';
/** The people a search finds: outlined in the accent, the one stepped to more strongly. */
const FOUND = 'var(--mrx-accent)';
/** How long typing rests before the view moves to what the search finds. */
const FIND_SETTLE_MS = 350;
/** How much of the drawing's foot the search and years cover: their height and the gap under them. */
const FIND_ROOM = 120;
/** Room round what the search finds when the view is fitted to it. */
const FIND_MARGIN = 48;
/** How a family of foster, adoptive or step parents is drawn: dashed, where blood is a plain line. */
const KIND_DASH = '5 4';

const DIRECTIONS: readonly FamilyDirection[] = ['up', 'down'];

type Layout = ReturnType<typeof layoutFamily>;

/**
 * Where on screen the card whose name opened another tree was, and at what zoom: the next tree drawn
 * on that person within `HANDOFF_MS` puts their card there.
 */
let handoff: { path: string; x: number; y: number; scale: number; at: number } | null = null;
const HANDOFF_MS = 10_000;

/** `card` in the middle of the box at `scale`. */
const centredOnCard = (card: { x: number; y: number }, scale: number, size: PanZoomSize) =>
  centredOn({ x: card.x + CARD_WIDTH / 2, y: card.y + CARD_HEIGHT / 2 }, scale, size);

/** A bar's tooth: a vertical line from the bar at `y` to `end`, above it or below it. */
type Tooth = { x: number; end: number };

/**
 * A horizontal bar at `y` with its teeth, as one SVG path.
 *
 * A tooth at either end of the bar turns into it round a corner; every other one meets it at a
 * plain T, so no two curves ever cross. An end with teeth both above and below is a line straight
 * through, and the bar meets it at a T as well. Teeth at one x (and a bar of no length) are straight
 * lines through `y`.
 */
const barPath = (y: number, teeth: Tooth[]): string => {
  const left = Math.min(...teeth.map((tooth) => tooth.x));
  const right = Math.max(...teeth.map((tooth) => tooth.x));
  const at = (x: number) => teeth.filter((tooth) => Math.abs(tooth.x - x) < 0.5);
  const turns = (x: number) => right - left >= 1 && at(x).length === 1;
  const radius = (tooth: Tooth) => Math.min(CORNER_RADIUS, (right - left) / 2, Math.abs(tooth.end - y));

  const parts: string[] = [];
  for (const tooth of teeth) {
    const end = Math.abs(tooth.x - left) < 0.5 ? left : Math.abs(tooth.x - right) < 0.5 ? right : null;
    if (end === null || !turns(end)) {
      parts.push(`M ${tooth.x} ${tooth.end} V ${y}`);
      continue;
    }
    const r = radius(tooth);
    const dy = Math.sign(tooth.end - y);
    const dx = end === left ? 1 : -1;
    parts.push(`M ${tooth.x} ${tooth.end} V ${y + dy * r} Q ${tooth.x} ${y} ${tooth.x + dx * r} ${y}`);
  }
  const from = turns(left) ? left + radius(at(left)[0]) : left;
  const to = turns(right) ? right - radius(at(right)[0]) : right;
  if (to > from) parts.push(`M ${from} ${y} H ${to}`);
  return parts.join(' ');
};

/** Halfway down a family's trunk: where its two bars' halves of it meet, and its kind is written when lit. */
const trunkMiddle = ({ fromY, coupleY, siblingY }: FamilyLines): number => ((coupleY ?? fromY) + siblingY) / 2;

/**
 * A family's lines as one SVG path: the parents' stems into the couple bar, the trunk from its
 * middle down to the sibling bar, and the drops into the children. The trunk is a tooth of both
 * bars, each drawing its own half, so either bar turns into it where it is the bar's end without
 * the other's half running on past the turn.
 */
const familyPath = (family: FamilyLines): string => {
  const { parents, fromY, coupleY, trunkX, siblingY, children, toY } = family;
  const middle = coupleY !== undefined ? trunkMiddle(family) : fromY;
  return [
    coupleY !== undefined ? barPath(coupleY, [...parents.map((x) => ({ x, end: fromY })), { x: trunkX, end: middle }]) : '',
    barPath(siblingY, [{ x: trunkX, end: middle }, ...children.map((x) => ({ x, end: toY }))]),
  ].join(' ');
};

export type FamilyTreeProps = {
  graph: FamilyGraph | null;
  loading: boolean;
  /** The cards each direction was expanded from: those stop offering to expand that way. */
  expanded: Readonly<Record<FamilyDirection, ReadonlySet<string>>>;
  /** The card and direction being fetched, so its bulge can say so. */
  expanding: { path: string; direction: FamilyDirection } | null;
  /** Pull in the generation above (`up`) or below (`down`) a card. */
  onExpand: (path: string, direction: FamilyDirection) => void;
  /** Given, a card expanded one way offers to fold those relatives away again, and this does it. */
  onCollapse?: (path: string, direction: FamilyDirection) => void;
  /** Given, a button in the corner expands the person's ancestors and descendants as far as they go. */
  onExpandAll?: () => void;
  /** Given, a button in the corner folds every expand back, to the tree as it opened. */
  onCollapseAll?: () => void;
  /** Relation edits are an administrator action on a person's detail page. */
  editable?: boolean;
  onAddRelation: (path: string, kind: 'parent' | 'partner' | 'child') => void;
  onRemoveRelation: (path: string) => void;
  emptyMessage?: string;
  /** Start zoomed so the whole family fits the box, instead of at full size centred on the person. */
  fit?: boolean;
  /**
   * Draws the inside of a person's card, in place of the portrait, the name linking to their page
   * and the relations menu: for a tree of people who are not all the archive's. The card's box,
   * place and expand bulges stay the tree's.
   */
  renderCard?: (node: FamilyNode) => ReactNode;
  /**
   * Take the parent's whole height, edge to edge, rather than a box sized to the family: for a page
   * or tab that is the tree (in a `FillWindow`), its parent a flex column. Such a tree has a search
   * and years at its foot, as the map has.
   */
  fill?: boolean;
  /**
   * Room at the right and the bottom the drawing keeps clear, for a panel floating over it: fitting
   * and centring use the rest, and the controls stand left of the right inset.
   */
  inset?: { right?: number; bottom?: number };
  /**
   * Given, a plain click on a person's name calls it with their path instead of opening their page:
   * for a page that opens them in a tree of their own. Their card is then drawn where it was on
   * screen, at the same zoom, when that tree opens on them.
   */
  onOpen?: (path: string) => void;
};

/**
 * The family, drawn — inline, and full screen on request.
 *
 * The full-screen view is a second drawing of the same graph over the whole window, as the
 * lightbox is: no header, only the drawing, its controls and an X in the corner. It is a second
 * drawing rather than the inline one moved there, so each keeps its own view, and closing it
 * leaves the inline tree exactly as the reader left it.
 */
export function FamilyTree(props: FamilyTreeProps) {
  const [screen, setScreen] = useState(false);
  const rootName = props.graph ? props.graph.nodes[props.graph.root]?.name : undefined;
  const close = () => setScreen(false);
  useBackCloses(screen, close);

  return (
    <>
      <FamilyDrawing {...props} fill={props.fill ?? false} onScreen={() => setScreen(true)} />
      <Modal
        opened={screen}
        onClose={close}
        fullScreen
        withCloseButton={false}
        padding={0}
        aria-label={rootName ? `Family of ${rootName}` : 'Family'}
        styles={{
          content: { display: 'flex', flexDirection: 'column' },
          body: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' },
        }}
      >
        {/* Alone over the window, no panel floats over it to keep clear of. */}
        <FamilyDrawing {...props} inset={undefined} fit fill fullScreen onScreen={close} />
      </Modal>
    </>
  );
}

type FamilyDrawingProps = FamilyTreeProps & {
  /** Take the parent's whole height, edge to edge, rather than a box sized to the drawing. */
  fill: boolean;
  /** The drawing over the whole window, whose corner button, an X, closes it. */
  fullScreen?: boolean;
  /** Given, a button in the corner calls it: into full screen, out of it when `fullScreen`. */
  onScreen?: () => void;
};

/**
 * One drawing of the family, in a box it is dragged and zoomed in, as a map is.
 *
 * Geometry comes from `layoutFamily`, which is pure and tested; this places the
 * cards it was given and draws the lines between them. The connectors are one
 * `<svg>` behind the cards rather than borders on them, because a line from a
 * parent to a child crosses the gap between two rows and belongs to neither.
 *
 * The drawing is moved with a transform rather than scrolled, by the gestures `usePanZoom` reads:
 * dragged, pinched, zoomed with the wheel and by a double tap, never smaller than fitting. A tap
 * on a card's name or buttons stays theirs.
 */
function FamilyDrawing(
  {
    graph,
    loading,
    expanded,
    expanding,
    onExpand,
    onCollapse,
    onExpandAll,
    onCollapseAll,
    onAddRelation,
    onRemoveRelation,
    editable = true,
    emptyMessage,
    fit = false,
    renderCard,
    fill,
    inset,
    fullScreen = false,
    onScreen,
    onOpen,
  }: FamilyDrawingProps,
) {
  // A tree that fills its box has a search and years floating at its foot, as the map has: the
  // years leave out who did not live in them, the search outlines whom it finds and moves the view
  // to them.
  const find = fill;
  const now = useMemo(() => new Date().getFullYear(), []);
  const bounds = useMemo(() => (find && graph ? familyYears(graph, now) : null), [find, graph, now]);
  /** The years kept, `null` for all; the draft follows a handle until it is let go. */
  const [years, setYears] = useState<[number, number] | null>(null);
  const [yearDraft, setYearDraft] = useState<[number, number] | null>(null);
  const keep = useMemo(() => (graph && years ? livedWithin(graph, years, now) : undefined), [graph, years, now]);
  const layout = useMemo(() => (graph ? layoutFamily(graph, keep) : null), [graph, keep]);
  const [query, setQuery] = useState('');
  /** The one found person the view was last stepped to, by their place among those found. */
  const [step, setStep] = useState(-1);
  const root = graph?.root;

  /** The family whose lines the pointer is on, or a finger last tapped. */
  const [lit, setLit] = useState<string | null>(null);
  // useId's colons are not valid in a selector.
  const scope = `mrx-family-${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const insetRight = inset?.right ?? 0;
  // The search and years at the foot are kept clear as a panel is.
  const insetBottom = (inset?.bottom ?? 0) + (find ? FIND_ROOM : 0);

  const panZoom = usePanZoom({
    content: layout && layout.cards.length > 0 ? layout : null,
    // Zoomed out as far as fitting and no further: smaller than that is empty box.
    minScale: (box) => layout ? fitScale(layout, box) : MIN_FIT_SCALE,
    inset: { right: insetRight, bottom: insetBottom },
    onPress: (target) => {
      if (!(target instanceof Element && target.closest('[data-family]'))) setLit(null);
    },
  });
  const { size, view, fitted, dragging, setView, animateTo } = panZoom;

  /** The card whose expand was asked for last, which stays put while the drawing grows round it. */
  const anchorPath = useRef<string | null>(null);
  const placedFor = useRef<string | null>(null);
  const placedLayout = useRef<Layout | null>(null);

  // Before paint: a new person is shown fitted or centred on them; a resized
  // fitted drawing fits again; and a drawing that grew keeps the card the
  // reader expanded where it was on screen, rather than letting the new
  // origin throw it somewhere else, while the rest is laid out afresh round it.
  useLayoutEffect(() => {
    if (!layout || !root || size.width === 0 || size.height === 0 || layout.cards.length === 0) return;
    const previous = placedLayout.current;
    placedLayout.current = layout;
    const rootCard = layout.byPath[root];

    const anchor = anchorPath.current;
    anchorPath.current = null;

    if (placedFor.current !== root || !panZoom.current()) {
      placedFor.current = root;
      // Opened from another tree's card: that card where it was, at that zoom.
      if (rootCard && handoff && handoff.path === root && Date.now() - handoff.at < HANDOFF_MS) {
        const { x, y, scale } = handoff;
        setView(clampView({ scale: Math.max(scale, fitScale(layout, size)), x: x - rootCard.x * scale, y: y - rootCard.y * scale }, layout, size));
        return;
      }
      // A family that fits at full size is shown whole, wherever its person is in it.
      if (fit || !rootCard || fitScale(layout, size) >= 1) setView(fitView(layout, size), fit);
      else setView(clampView(centredOnCard(rootCard, 1, size), layout, size));
      return;
    }
    // A fitted drawing fits again, except round an expand: the card the reader
    // pressed stays under their finger, and the view is theirs from then on.
    if (panZoom.isFitted() && !(anchor && previous !== layout)) {
      setView(fitView(layout, size), true);
      return;
    }
    let next = panZoom.current()!;
    const kept = anchor ?? root;
    const before = previous?.byPath[kept];
    const after = layout.byPath[kept];
    if (previous !== layout && before && after) {
      next = { ...next, x: next.x + (before.x - after.x) * next.scale, y: next.y + (before.y - after.y) * next.scale };
    }
    setView(clampView({ ...next, scale: Math.max(next.scale, fitScale(layout, size)) }, layout, size));
  }, [layout, root, size, fit]);

  // The drawing itself depends on the graph and not on the view, so dragging
  // re-renders only the transform round it; a lit family is drawn on its own
  // between the lines and the cards, so lighting one re-renders neither.
  const lines = useMemo(() => {
    if (!layout) return null;
    return (
      <svg width={layout.width} height={layout.height} style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }} aria-hidden='true'>
        {
          /* A solid colour mixed with the ground rather than an opacity: an opacity group is
            drawn on a layer of its own, which a zoomed drawing leaves smeared over the ground
            until it is drawn again, and lines that meet are no darker than one either way. */
        }
        <g>
          {layout.families.map((family) => (
            <path
              key={family.key}
              d={familyPath(family)}
              fill='none'
              style={{ stroke: LINE }}
              strokeWidth={1.5}
              strokeLinecap='round'
              strokeDasharray={family.kind ? KIND_DASH : undefined}
            />
          ))}
        </g>
        {
          /* A wider, unseen stroke along each family's lines, so a pointer finds
            one without having to land on a pixel and a half. */
        }
        <g fill='none' stroke='transparent' strokeWidth={LINE_HIT_WIDTH} style={{ pointerEvents: 'stroke', cursor: 'pointer' }}>
          {layout.families.map((family) => (
            <path
              key={family.key}
              data-family={family.key}
              d={familyPath(family)}
              onPointerEnter={(event) => event.pointerType === 'mouse' && setLit(family.key)}
              onPointerLeave={(event) => event.pointerType === 'mouse' && setLit((current) => (current === family.key ? null : current))}
              onClick={() => setLit(family.key)}
            />
          ))}
        </g>
        {layout.unions.map((union) => {
          const middle = (union.x1 + union.x2) / 2;
          return (
            <g key={union.key}>
              <line x1={union.x1} y1={union.y} x2={union.x2} y2={union.y} stroke='var(--mantine-color-dimmed)' strokeWidth={2} />
              {
                /* The years the partnership ran, where there are any; imported
                  relations carry none (ein/core#66). */
              }
              {union.from && <text x={middle} y={union.y - 5} textAnchor='middle' fontSize={10} fill='var(--mantine-color-dimmed)'>{union.from}</text>}
              {union.to && <text x={middle} y={union.y + 13} textAnchor='middle' fontSize={10} fill='var(--mantine-color-dimmed)'>{union.to}</text>}
            </g>
          );
        })}
      </svg>
    );
  }, [layout]);

  const drawing = useMemo(() => {
    if (!graph || !layout) return null;
    return (
      <>
        {layout.cards.map((card) => {
          const node = graph.nodes[card.path];
          if (!node) {
            return null;
          }
          // What the graph knows exists minus what is on screen. Once a
          // direction is expanded it offers to fold back instead, even if a
          // relation there could not be read.
          const parents = expanded.up.has(card.path) ? 0 : node.parentCount - node.parents.length;
          const children = expanded.down.has(card.path) ? 0 : node.childCount - node.children.length;

          return (
            <FamilyTreeCard
              key={card.path}
              node={node}
              x={card.x}
              y={card.y}
              isRoot={card.path === graph.root}
              moreParents={parents}
              moreChildren={children}
              expanding={expanding?.path === card.path ? expanding.direction : null}
              onExpand={(direction) => {
                anchorPath.current = card.path;
                onExpand(card.path, direction);
              }}
              collapsible={DIRECTIONS.filter((direction) => expanded[direction].has(card.path))}
              onCollapse={onCollapse && ((direction) => {
                anchorPath.current = card.path;
                onCollapse(card.path, direction);
              })}
              editable={editable}
              onAddRelation={(kind) => onAddRelation(card.path, kind)}
              onRemoveRelation={() => onRemoveRelation(card.path)}
              onOpen={onOpen && (() => {
                const current = panZoom.current();
                if (current) {
                  handoff = { path: card.path, x: current.x + card.x * current.scale, y: current.y + card.y * current.scale, scale: current.scale, at: Date.now() };
                }
                onOpen(card.path);
              })}
              content={renderCard?.(node)}
            />
          );
        })}
      </>
    );
  }, [graph, layout, expanded, expanding, editable, onExpand, onCollapse, onAddRelation, onRemoveRelation, renderCard, onOpen]);

  /** Who the search finds among those drawn, in the drawing's order. */
  const found = useMemo(
    () => (layout && graph && query.trim() ? layout.cards.filter((card) => graph.nodes[card.path] && nameMatches(graph.nodes[card.path], query)) : []),
    [layout, graph, query],
  );
  /** The view that shows `cards` whole, no closer than full size and no further out than fitting. */
  const showing = (cards: readonly { x: number; y: number }[]) => {
    if (!layout) return null;
    const left = Math.min(...cards.map((card) => card.x)) - FIND_MARGIN;
    const right = Math.max(...cards.map((card) => card.x + CARD_WIDTH)) + FIND_MARGIN;
    const top = Math.min(...cards.map((card) => card.y)) - FIND_MARGIN;
    const bottom = Math.max(...cards.map((card) => card.y + CARD_HEIGHT)) + FIND_MARGIN;
    const scale = Math.min(1, Math.max(fitScale(layout, size), Math.min(size.width / (right - left), size.height / (bottom - top))));
    return clampView(centredOn({ x: (left + right) / 2, y: (top + bottom) / 2 }, scale, size), layout, size);
  };
  // Once typing rests, the view moves to everyone the search finds; a change of years that keeps
  // the same people found leaves the view where it is.
  const foundKey = found.map((card) => card.path).join('\n');
  useEffect(() => {
    setStep(-1);
    if (found.length === 0 || size.width === 0) return;
    const timer = setTimeout(() => {
      const view = showing(found);
      if (view) animateTo(view);
    }, FIND_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [foundKey]);

  /** Enter steps to the next one found, Shift+Enter back, each centred at full size. */
  const stepTo = (by: number) => {
    if (!layout || found.length === 0) return;
    const next = (step + by + found.length) % found.length;
    setStep(next);
    animateTo(clampView(centredOnCard(found[next], 1, size), layout, size));
  };

  const yearValue: [number, number] | null = bounds ? yearDraft ?? years ?? bounds : null;
  const yearLabel = (year: number) => (
    <Text size='md' fw={700} c={years ? 'white' : 'gray.3'} style={{ flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>
      {year}
    </Text>
  );
  // The map's floating search, at the foot of the drawing: the box, a hairline, then the years.
  const findBox = find && graph && (
    <Box className='mrx-map-search' style={{ zIndex: 2 }}>
      <TextInput
        value={query}
        onChange={(event) => setQuery(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter') return;
          event.preventDefault();
          stepTo(event.shiftKey ? -1 : 1);
        }}
        size='md'
        placeholder='Find someone in the tree'
        aria-label='Find someone in the tree'
        leftSection={<IconSearch size={18} />}
        rightSection={query.trim()
          ? (
            <Text size='sm' c='dimmed' style={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
              {found.length === 0 ? 'none' : step >= 0 ? `${step + 1} / ${found.length}` : found.length}
            </Text>
          )
          : undefined}
        rightSectionWidth={72}
      />
      {bounds && yearValue && (
        <>
          <Box className='mrx-map-search-divider' />
          <Group className='mrx-map-years' gap='sm' wrap='nowrap'>
            {yearLabel(yearValue[0])}
            <RangeSlider
              min={bounds[0]}
              max={bounds[1]}
              value={yearValue}
              minRange={0}
              onChange={setYearDraft}
              onChangeEnd={(value) => {
                setYearDraft(null);
                // Both handles at the ends is no limit at all.
                setYears(value[0] <= bounds[0] && value[1] >= bounds[1] ? null : value);
              }}
              label={null}
              size='sm'
              aria-label='Years'
              style={{ flex: 1, minWidth: 0 }}
              styles={{ track: { '--slider-bg': 'rgba(255, 255, 255, .22)' } }}
            />
            {yearLabel(yearValue[1])}
          </Group>
        </>
      )}
    </Box>
  );

  if (loading && !layout) {
    return <PageLoader label='Loading family tree…' />;
  }

  if (!layout || layout.cards.length === 0 || !graph) {
    // Years nobody lived in leave the years in reach, to widen again.
    if (findBox && years) {
      return (
        <Box style={fill ? { flex: 1, minHeight: 0, position: 'relative' } : { position: 'relative', height: MAX_VIEWPORT_HEIGHT }}>
          <Text c='dimmed' size='sm' p='md'>Nobody in this tree lived in {years[0]}–{years[1]}.</Text>
          {findBox}
        </Box>
      );
    }
    return <Text c='dimmed' size='sm' p={fill ? 'md' : undefined}>{emptyMessage ?? 'No family recorded yet.'}</Text>;
  }

  // Inline, a small family is a small box: reserving five rows of height for
  // two rows of cards is a box of empty space under them. Sized from the scale
  // the drawing starts at, not the current one, so zooming never moves the page.
  const startScale = fit ? fitScale(layout, { width: size.width, height: MAX_VIEWPORT_HEIGHT }) : 1;
  const inlineHeight = Math.max(MIN_VIEWPORT_HEIGHT, Math.min(MAX_VIEWPORT_HEIGHT, layout.height * startScale)) + VIEWPORT_BORDER;
  const rootCard = layout.byPath[graph.root];
  // As the cards' bulges count them: a card not expanded that way with relatives left to show.
  const expandable = layout.cards.some((card) => {
    const node = graph.nodes[card.path];
    return node && ((!expanded.up.has(card.path) && node.parentCount > node.parents.length) ||
      (!expanded.down.has(card.path) && node.childCount > node.children.length));
  });
  const collapsible = expanded.up.size + expanded.down.size > 0;
  const litFamily = lit ? layout.families.find((family) => family.key === lit) : undefined;

  return (
    <Box style={fill ? { flex: 1, minHeight: 0, position: 'relative' } : { position: 'relative' }}>
      <Box
        ref={panZoom.ref}
        id={scope}
        style={{
          height: fill ? undefined : inlineHeight,
          ...(fill ? { position: 'absolute', inset: 0 } : {
            position: 'relative',
            border: '1px solid var(--mantine-color-default-border)',
            borderRadius: 'var(--mantine-radius-md)',
          }),
          overflow: 'hidden',
          touchAction: 'none',
          userSelect: 'none',
          cursor: dragging ? 'grabbing' : 'grab',
          background: 'var(--mrx-surface-base)',
        }}
      >
        <HatGround width={size.width + insetRight} height={size.height + insetBottom} seed={`family:${graph.root}`} />
        {found.length > 0 && (
          <style>
            {`${found.map((card) => `#${scope} [data-person="${CSS.escape(card.path)}"]`).join(', ')} { outline: 2px solid ${FOUND}; outline-offset: 2px; }`}
            {step >= 0 && found[step] && `#${scope} [data-person="${CSS.escape(found[step].path)}"] { outline-width: 3px; outline-offset: 4px; }`}
          </style>
        )}
        {litFamily && (
          <style>
            {`${litFamily.people.map((path) => `#${scope} [data-person="${CSS.escape(path)}"]`).join(', ')} { outline: 2px solid ${LIT}; outline-offset: 1px; }`}
          </style>
        )}
        {
          /* Hidden until the box is measured and the view placed: one frame at
            full size first would be a flash of a huge tree, then a jump. */
        }
        <Box
          style={{
            position: 'absolute',
            left: 0,
            top: 0,
            width: layout.width,
            height: layout.height,
            transformOrigin: '0 0',
            transform: view ? `translate(${view.x}px, ${view.y}px) scale(${view.scale})` : undefined,
            visibility: view ? undefined : 'hidden',
          }}
        >
          {lines}
          {litFamily && (
            <svg width={layout.width} height={layout.height} style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }} aria-hidden='true'>
              <path
                d={familyPath(litFamily)}
                fill='none'
                stroke={LIT}
                strokeWidth={2.5}
                strokeLinecap='round'
                strokeDasharray={litFamily.kind ? KIND_DASH : undefined}
              />
              {/* What foster, adoptive or step parents are, beside their trunk while their lines are lit. */}
              {litFamily.kind && (
                <text x={litFamily.trunkX + 6} y={trunkMiddle(litFamily) + 3} fontSize={10} fill={LIT}>
                  {litFamily.kind}
                </text>
              )}
            </svg>
          )}
          {drawing}
        </Box>
      </Box>

      {
        /* The controls stand on the drawing in its corner, as a map's do, and
          outside the box's own listeners so pressing one never starts a drag. */
      }
      <Stack className='mrx-map-corner' gap='xs' style={{ right: 10 + insetRight, zIndex: 2 }}>
        {onScreen && (
          <Tooltip label={fullScreen ? 'Close' : 'Full screen'} position='left'>
            <ActionIcon
              className='mrx-map-button'
              onClick={onScreen}
              aria-label={fullScreen ? 'Close the full-screen tree' : 'Show the family tree full screen'}
            >
              {fullScreen ? <IconX size={22} /> : <IconMaximize size={22} />}
            </ActionIcon>
          </Tooltip>
        )}
        <Tooltip label='Fit the whole family' position='left'>
          <ActionIcon
            className='mrx-map-button'
            disabled={fitted || (view !== null && sameView(view, fitView(layout, size)))}
            onClick={() => animateTo(fitView(layout, size), true)}
            aria-label='Fit the whole family'
          >
            <IconZoomScan size={22} />
          </ActionIcon>
        </Tooltip>
        {rootCard && !fitted && (
          <Tooltip label='Centre on this person' position='left'>
            <ActionIcon
              className='mrx-map-button'
              onClick={() => animateTo(clampView(centredOnCard(rootCard, view?.scale ?? 1, size), layout, size))}
              aria-label='Centre on this person'
            >
              <IconFocusCentered size={22} />
            </ActionIcon>
          </Tooltip>
        )}
        {onExpandAll && (
          <Tooltip label='Expand all ancestors and descendants' position='left'>
            <ActionIcon
              className='mrx-map-button'
              disabled={!expandable || expanding !== null}
              onClick={onExpandAll}
              aria-label='Expand all ancestors and descendants'
            >
              <IconArrowsMoveVertical size={22} />
            </ActionIcon>
          </Tooltip>
        )}
        {onCollapseAll && (
          <Tooltip label='Collapse to parents and children' position='left'>
            <ActionIcon
              className='mrx-map-button'
              disabled={!collapsible}
              onClick={onCollapseAll}
              aria-label='Collapse to parents and children'
            >
              <IconFold size={22} />
            </ActionIcon>
          </Tooltip>
        )}
        {loading && (
          <Box className='mrx-map-loading' role='status' aria-label='Loading the family' style={{ position: 'static' }}>
            <Loader size={18} />
          </Box>
        )}
      </Stack>
      {findBox}
    </Box>
  );
}
