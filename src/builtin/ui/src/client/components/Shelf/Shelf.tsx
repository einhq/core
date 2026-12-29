import { Anchor, Box, Text, Title, UnstyledButton } from '@mantine/core';
import { useIntersection } from '@mantine/hooks';
import { type CSSProperties, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { EntityCardSkeleton } from '../EntityCard/EntityCard.tsx';
import { useCardLook } from '../EntityCard/cardLook.tsx';
import { TablerIcon } from '../Icon/TablerIcon.tsx';

/** How long it is still before it has come to rest. */
const REST_MS = 140;
/** Pixels from an end within which it stands there. */
const END = 3;
/** How far outside the screen a shelf is when it is filled. */
const NEAR = '600px 0px';
/** The empty cards it stands with until its own are known. */
const EMPTY = 12;

const still = (): boolean => matchMedia('(prefers-reduced-motion: reduce)').matches;

export type ShelfProps<T> = {
  title: string;
  /** How many there are in all, beside the title, where the shelf has only some of them. */
  total?: number;
  /** Where the title leads: the page that has all of it. */
  href?: string;
  /** Stands before the title. */
  icon?: ReactNode;
  /** `undefined` until they are known: the shelf stands with empty cards then. One with none is not there at all. */
  items: readonly T[] | undefined;
  itemKey: (item: T) => string;
  /** Draws one card. */
  children: (item: T) => ReactNode;
  /** The shelf nears the screen, said once: the moment to ask for what is only read for it. */
  onNear?: () => void;
};

/**
 * A row of cards that scrolls sideways, by a swipe and by the arrows over its ends. An arrow is there
 * only where there is more that way: none at its first card before it, and none at its last after it.
 * One pressed to glide to that end is gone from sight as the glide starts.
 * A shelf far down a page has no cards until it nears the screen, only the height they will take.
 */
export function Shelf<T>({ title, total, href, icon, items, itemKey, children, onNear }: ShelfProps<T>) {
  const { aspect, size, kinds } = useCardLook();
  const { ref, entry } = useIntersection<HTMLElement>({ rootMargin: NEAR });
  const [near, setNear] = useState(false);
  const inSight = entry?.isIntersecting === true;
  useEffect(() => {
    if (!inSight || near) return;
    setNear(true);
    onNear?.();
  }, [inSight, near, onNear]);

  if (items?.length === 0) return null;

  return (
    <Box
      ref={ref}
      component='section'
      className='mrx-shelf'
      aria-label={title}
      style={{ '--mrx-shelf-size': size, '--mrx-shelf-aspect': aspect } as CSSProperties}
    >
      <Title order={2} className='mrx-shelf-title'>
        {icon}
        {href ? <Anchor component={Link} to={href} inherit c='inherit'>{title}</Anchor> : title}
        {total !== undefined && <Text span inherit c='dimmed' fw={500}>{total.toLocaleString()}</Text>}
      </Title>
      {near
        ? <Row title={title} items={items} itemKey={itemKey} card={children} />
        : <Box className='mrx-shelf-row mrx-shelf-far' data-ground={kinds !== 'none' || undefined} />}
    </Box>
  );
}

type RowProps<T> = { title: string; items: readonly T[] | undefined; itemKey: (item: T) => string; card: (item: T) => ReactNode };

function Row<T>({ title, items, itemKey, card }: RowProps<T>) {
  const row = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState({ before: false, after: false });
  // The end it glides to, whose arrow is out of sight but takes a second quick press, which would else open the card under it.
  const [leaving, setLeaving] = useState<'before' | 'after' | null>(null);
  // Where it glides to, which a press on its way goes on from.
  const target = useRef<number | null>(null);
  const rest = useRef<number | undefined>(undefined);
  const count = items?.length ?? 0;

  const look = () => {
    const { scrollLeft, scrollWidth, clientWidth } = row.current!;
    const before = scrollLeft > END;
    const after = scrollLeft < scrollWidth - clientWidth - END;
    setMore((now) => now.before === before && now.after === after ? now : { before, after });
  };

  const onScroll = () => {
    look();
    clearTimeout(rest.current);
    rest.current = setTimeout(() => {
      target.current = null;
      setLeaving(null);
    }, REST_MS);
  };

  useLayoutEffect(() => {
    look();
    const observer = new ResizeObserver(look);
    observer.observe(row.current!);
    return () => observer.disconnect();
  }, [count]);

  useLayoutEffect(() => () => clearTimeout(rest.current), []);

  const page = (direction: 1 | -1) => {
    const element = row.current!;
    const to = (target.current ?? element.scrollLeft) + direction * element.clientWidth * 0.8;
    const last = element.scrollWidth - element.clientWidth;
    target.current = Math.max(0, Math.min(to, last));
    setLeaving(target.current <= END ? 'before' : target.current >= last - END ? 'after' : null);
    element.scrollTo({ left: target.current, behavior: still() ? 'auto' : 'smooth' });
  };
  const arrow = (side: 'before' | 'after') => (
    <UnstyledButton
      className='mrx-shelf-arrow'
      data-side={side}
      data-leaving={leaving === side || undefined}
      aria-label={`${title}: ${side === 'before' ? 'back' : 'more'}`}
      onClick={() => page(side === 'before' ? -1 : 1)}
    >
      <TablerIcon name={side === 'before' ? 'chevron-left' : 'chevron-right'} size={56} stroke={2.5} />
    </UnstyledButton>
  );

  return (
    <Box className='mrx-shelf-row'>
      <Box ref={row} className='mrx-shelf-cards' onScroll={onScroll}>
        {!items && Array.from({ length: EMPTY }, (_, index) => <EntityCardSkeleton key={index} />)}
        {items?.map((item) => <Box key={itemKey(item)}>{card(item)}</Box>)}
      </Box>
      {count > 0 && (more.before || leaving === 'before') && arrow('before')}
      {count > 0 && (more.after || leaving === 'after') && arrow('after')}
    </Box>
  );
}
