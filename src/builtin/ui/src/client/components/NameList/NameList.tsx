import { Box, Text } from '@mantine/core';
import { useSignals } from '@preact/signals-react/runtime';
import { type CSSProperties, type PointerEvent, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { coverAt } from '../../lib/cover.ts';
import { kindColors } from '../../lib/entity-kind.ts';
import { kindStyleOf } from '../Icon/kindStyle.ts';
import { useCardLook } from '../EntityCard/cardLook.tsx';

/** One line of a `NameList`. */
export type NameLine = {
  name: string;
  /** The route it opens. */
  href?: string;
  linkState?: unknown;
  /** Said at the right of the name: a person's years, an album's dates. */
  fact?: ReactNode;
  /** How many it holds, last on the line; left out when 0. */
  count?: number;
  /** The path of its cover, shown beside the pointer while it is on the line. */
  cover?: string;
  /** The cover's URL, for a picture that is no file's own rendition. */
  coverUrl?: string;
  /** Its kind, or its node type, whose icon stands before the name where kinds are mixed. */
  kind?: string;
};

export type NameListProps<T> = {
  items: readonly T[];
  itemKey: (item: T) => string;
  /** What a line says of an item. `grouped` is whether it stands under its group's name, and need not say it again. */
  line: (item: T, grouped: boolean) => NameLine;
  /** What an item is under: a year, a letter. In the list's own order, in which a group's items stand together; no groups without it. */
  group?: (item: T) => string;
  /** The narrowest a column gets, in px. */
  column?: number;
  /** A group whose lines say more than the others', and its columns' narrowest. */
  wideGroup?: { group: string; column: number };
};

/** Fewer than this are seen at once, and need no letters to be found by. */
const FEW = 40;
/** Between the pointer and the picture beside it, and between that and the window's edge, in px. */
const BESIDE = 22;
const EDGE = 12;

/**
 * Everything a page has, by name: lines in as many columns as fit, read down the page, with what
 * they are grouped by at the left, where it stays while its group goes by. For finding one among
 * hundreds, when what it is called is known and what it looks like is not.
 *
 * A line's picture shows beside the pointer while it is on the line.
 */
export function NameList<T>({ items, itemKey, line, group, column = 240, wideGroup }: NameListProps<T>) {
  const { aspect } = useCardLook();
  const [peeked, setPeeked] = useState<{ url: string; fallbackUrl?: string }>();
  const peek = useRef<HTMLDivElement>(null);
  const pointer = useRef({ x: 0, y: 0 });

  const groups = useMemo(() => {
    if (!group || items.length < FEW) return undefined;
    const parts: { name: string; items: T[] }[] = [];
    for (const item of items) {
      const name = group(item);
      if (parts.at(-1)?.name === name) parts.at(-1)!.items.push(item);
      else parts.push({ name, items: [item] });
    }
    return parts;
  }, [items, group]);

  const place = () => {
    const box = peek.current;
    if (!box) return;
    const { x, y } = pointer.current;
    const left = Math.min(globalThis.innerWidth - box.offsetWidth - EDGE, x + BESIDE);
    const top = Math.max(EDGE, Math.min(globalThis.innerHeight - box.offsetHeight - EDGE, y - box.offsetHeight / 2));
    box.style.translate = `${left}px ${top}px`;
  };

  // A line that has scrolled out from under a still pointer is no longer the one pointed at.
  useEffect(() => {
    if (!peeked) return;
    const hide = () => setPeeked(undefined);
    globalThis.addEventListener('scroll', hide, { capture: true, passive: true });
    return () => globalThis.removeEventListener('scroll', hide, true);
  }, [peeked]);

  const onPoint = (event: PointerEvent, item: T) => {
    if (event.pointerType === 'touch') return;
    pointer.current = { x: event.clientX, y: event.clientY };
    if (event.type === 'pointermove') return place();
    const { cover, coverUrl } = line(item, false);
    setPeeked(coverUrl ? { url: coverUrl } : coverAt(cover));
  };

  const lines = (these: readonly T[], grouped: boolean, width: number) => (
    <Box className='mrx-name-lines' style={{ '--mrx-name-column': `${width}px` } as CSSProperties}>
      {these.map((item) => <Line key={itemKey(item)} line={line(item, grouped)} onPoint={(event) => onPoint(event, item)} />)}
    </Box>
  );

  return (
    <Box className='mrx-name-list' onPointerLeave={() => setPeeked(undefined)}>
      {groups
        ? groups.map((part) => (
          <Box key={part.name} component='section' className='mrx-name-group' aria-label={part.name}>
            <Text component='h3' className='mrx-name-group-title'>
              <b>{part.name}</b>
              <span>{part.items.length.toLocaleString()}</span>
            </Text>
            {lines(part.items, true, part.name === wideGroup?.group ? wideGroup.column : column)}
          </Box>
        ))
        : lines(items, false, column)}
      {peeked && createPortal(
        <Box
          ref={(node: HTMLDivElement | null) => {
            peek.current = node;
            place();
          }}
          className='mrx-name-peek'
        >
          <img
            key={peeked.url}
            src={peeked.url}
            alt=''
            style={{ aspectRatio: String(aspect) }}
            onLoad={place}
            onError={(event) => {
              if (peeked.fallbackUrl && event.currentTarget.src !== new URL(peeked.fallbackUrl, location.href).href) event.currentTarget.src = peeked.fallbackUrl;
              else setPeeked(undefined);
            }}
          />
        </Box>,
        document.body,
      )}
    </Box>
  );
}

function Line({ line: { name, href, linkState, fact, count, kind }, onPoint }: { line: NameLine; onPoint: (event: PointerEvent) => void }) {
  useSignals();
  const style = kind ? kindStyleOf(kind) : undefined;
  const Icon = style?.icon;
  const content = (
    <>
      {Icon && (
        <span className='mrx-name-kind' role='img' aria-label={style!.label} title={style!.label}>
          <Icon size={16} />
        </span>
      )}
      <span className='mrx-name'>{name}</span>
      {fact && <span className='mrx-name-fact'>{fact}</span>}
      {count !== undefined && count > 0 && <span className='mrx-name-count'>{count.toLocaleString()}</span>}
    </>
  );
  const shared = {
    className: 'mrx-name-line',
    style: style ? kindColors(style.color) as CSSProperties : undefined,
    onPointerEnter: onPoint,
    onPointerMove: onPoint,
  };
  return href ? <Link to={href} state={linkState} {...shared}>{content}</Link> : <span {...shared}>{content}</span>;
}
