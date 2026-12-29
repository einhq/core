import { Box } from '@mantine/core';
import { type PointerEvent, useCallback, useEffect, useRef, useState } from 'react';
import { coverAt } from '../../lib/cover.ts';

/** One of the pictures in a thing, and what is said on it: the year it is from. */
export type CardPicture = { path: string; label?: string };

/** The most a picture is flipped through, its cover among them: more, and each is a few pixels of the pointer's way. */
const MOST = 10;
/** How long the pointer has been on a card before what is in it is asked for: one that only passes asks for nothing. */
const REST_MS = 120;

/**
 * Flips a card's picture through what is in it as the pointer crosses the card, its cover first.
 *
 * `handlers` go on the card; `pictures` are the ones after the cover, known once the pointer has
 * rested on the card, and `at` which one of all shows, 0 the cover. A finger has no hovering, and
 * asks for nothing.
 */
export function useCardFlip(load: (() => Promise<CardPicture[]>) | undefined, cover: string | undefined) {
  const [pictures, setPictures] = useState<CardPicture[]>([]);
  const [at, setAt] = useState<number>();
  const asked = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(timer.current);
    };
  }, []);

  const onPointerEnter = useCallback((event: PointerEvent) => {
    if (!load || event.pointerType === 'touch') return;
    setAt(0);
    if (asked.current) return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      asked.current = true;
      load().then((found) => {
        if (mounted.current) setPictures(found.filter((picture) => picture.path !== cover).slice(0, MOST - 1));
      }, () => {
        // Asked again the next time the pointer comes.
        asked.current = false;
      });
    }, REST_MS);
  }, [load, cover]);

  const onPointerMove = useCallback((event: PointerEvent) => {
    if (event.pointerType === 'touch' || pictures.length === 0) return;
    const box = event.currentTarget.getBoundingClientRect();
    const part = Math.floor((event.clientX - box.left) / box.width * (pictures.length + 1));
    setAt(Math.max(0, Math.min(pictures.length, part)));
  }, [pictures.length]);

  const onPointerLeave = useCallback(() => {
    clearTimeout(timer.current);
    setAt(undefined);
  }, []);

  return { pictures, at, handlers: load ? { onPointerEnter, onPointerMove, onPointerLeave } : {} };
}

/** The pictures over a card's cover while the pointer is on it, all of them loading, the one it is at in sight; and which one that is. */
export function CardFlip({ pictures, at }: { pictures: CardPicture[]; at: number | undefined }) {
  if (at === undefined || pictures.length === 0) return null;
  const label = at > 0 ? pictures[at - 1].label : undefined;
  return (
    <Box className='mrx-card-flip' aria-hidden>
      {pictures.map(({ path }, index) => {
        const image = coverAt(path)!;
        return (
          <img
            key={path}
            src={image.url}
            alt=''
            data-shown={index + 1 === at || undefined}
            onError={(event) => {
              if (image.fallbackUrl && event.currentTarget.src !== new URL(image.fallbackUrl, location.href).href) event.currentTarget.src = image.fallbackUrl;
            }}
          />
        );
      })}
      {label && <span className='mrx-card-flip-label'>{label}</span>}
      <span className='mrx-card-flip-bar'>
        {Array.from({ length: pictures.length + 1 }, (_, index) => <i key={index} data-at={index === at || undefined} />)}
      </span>
    </Box>
  );
}
