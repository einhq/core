import { Badge, Box, Center, Group, Skeleton, Text } from '@mantine/core';
import { useSignals } from '@preact/signals-react/runtime';
import { type CSSProperties, type ReactNode, type Ref, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useCardFit } from '../CardGrid/cardFit.ts';
import { coverAt } from '../../lib/cover.ts';
import { type EntityKind, kindColors } from '../../lib/entity-kind.ts';
import { formatRange, formatWhen } from '../../lib/format.ts';
import { kindStyleOf } from '../Icon/kindStyle.ts';
import { HatIdenticon } from '../Identity/HatIdenticon.tsx';
import { CardFlip, type CardPicture, useCardFlip } from './CardFlip.tsx';
import { useCardLook } from './cardLook.tsx';

/**
 * One card shape for everything that is a *thing* rather than a picture: albums, people, locations,
 * recipes, games, devices. The picture is the card, as a poster is; the name and a line of facts
 * stand under it.
 *
 * It is purely presentational — every caller owns its own fetching — because its
 * callers get their data different ways: a page already has every fact from one
 * listing, a search hit has to ask.
 *
 * The picture's shape is an **aspect ratio** the page chooses for its kind (`CardLookProvider`), so a
 * grid of people reads as portraits and one of games as screens, and every card in it is as high as
 * the next. Where kinds stand side by side the name and facts are on a ground of the kind's colour
 * (`CardLook.kinds`).
 */

/** Beyond this the row wraps and cards stop being the same height for no gain. */
const MAX_LABELS = 3;

export type EntityCardProps = {
  title: string;
  /**
   * The route the card opens. Its title is a link whose hit area stretches over the whole card,
   * so a click opens it in place and the browser's own ways open it in a new tab: a middle click,
   * Ctrl+click, or Open link in new tab from a right click.
   */
  href?: string;
  /** Router state handed along with `href`, as `navigate(to, { state })` would. */
  linkState?: unknown;
  /** For a card that does something other than open a route; one that opens a route takes `href`. */
  onClick?: () => void;
  /** The path of its cover, as a listing names it. */
  cover?: string;
  /** The cover's URL, for a picture that is no file's own rendition; it goes before `cover`. */
  coverUrl?: string;
  /** Second source for the cover, tried when `coverUrl` fails to load. */
  coverFallbackUrl?: string;
  /** Draws the cover whole, over itself blurred, instead of filling the picture's shape with it: for box art, which comes in every shape and is cut to none. */
  coverWhole?: boolean;
  /** What the card stands for: what its hats are drawn from without a cover, and its colour where kinds are mixed. */
  kind?: EntityKind;
  /** The node's type, where `kind` has no word for it: a module's own, whose `nodeTypes` name its icon and colour. */
  type?: string;
  /**
   * Drawn when there is no cover, in place of the hats. For the
   * cases where the kind is right but has more to say — a location with no
   * coordinates, an album the clusterer proposed.
   */
  icon?: ReactNode;
  /**
   * Drawn when there is no cover image, filling the picture — a location's map, a sensor's reading.
   * Takes the location of `icon`; a cover image, once there is one, still wins.
   */
  coverArt?: ReactNode;
  /**
   * How many it holds, at the end of its facts. Left out when absent or 0, since an album with
   * nothing in it should say nothing, not "0", and where it does not fit beside them.
   */
  count?: number;
  /** Said where the count stands, by a card that holds nothing to count: how many a recipe serves. */
  aside?: string;
  /** ISO dates, first among the facts (`formatWhen`); only `timeStart` is required. */
  timeStart?: string;
  timeEnd?: string;
  /** The line of facts under the name: a person's years, a recipe's time. With nothing at its end it takes a second line where the name leaves it one. */
  description?: string;
  labels?: string[];
  /** Kind, location, pinned… — rendered before the label badges. */
  badges?: ReactNode;
  /** `title` attribute, for the full path behind a name that is not unique. */
  hoverText?: string;
  /**
   * Over the picture's upper right corner: a button, which is not the card's link, or a mark. One
   * with `data-offer` is seen only on the card pointed at, where there is a pointer.
   */
  corner?: ReactNode;
  /**
   * The pictures in it, for the pointer to flip through as it crosses the card. Asked for once,
   * when the pointer has come to rest on the card; the cover may be among them.
   */
  flip?: () => Promise<CardPicture[]>;
  /** Buttons along the card's foot, over the card's link: their clicks stay theirs and do not open the card. */
  actions?: ReactNode;
  /**
   * Goes on the card itself, not on a wrapper: the callers attach a viewport
   * observer here, and an extra div between the grid and the card would break
   * the equal-height row that a grid gives.
   */
  ref?: Ref<HTMLDivElement>;
};

export { formatRange };

export function EntityCard({
  title,
  href,
  linkState,
  onClick,
  cover,
  coverUrl,
  coverFallbackUrl,
  coverWhole,
  kind,
  type,
  icon,
  coverArt,
  count,
  aside,
  timeStart,
  timeEnd,
  description,
  labels,
  badges,
  hoverText,
  corner,
  flip,
  actions,
  ref,
}: EntityCardProps) {
  useSignals();
  const { aspect, kinds } = useCardLook();
  const { pictures, at, handlers } = useCardFlip(flip, cover);

  const listed = coverUrl ? undefined : coverAt(cover);
  const url = coverUrl ?? listed?.url;
  // How many of this cover's URLs have failed to load. With none left the hats take over, as if
  // there had been no cover at all; a new URL — a cover that lands late, its renditions still being
  // made — gets its chance.
  const [failed, setFailed] = useState<{ url?: string; count: number }>({ count: 0 });
  const tried = failed.url === url ? failed.count : 0;
  const src = [url, coverUrl ? coverFallbackUrl : listed?.fallbackUrl][tried];

  const style = kinds === 'none' ? undefined : kindStyleOf(kind, type);
  const facts = [formatWhen(timeStart, timeEnd), description].filter(Boolean).join(', ');
  const word = kinds === 'word' ? style?.label : undefined;
  // A date, and whatever follows a kind's name, is never broken in two: half of it would say something else.
  const whole = Boolean(facts && (word || !description));
  const counted = word ? undefined : count ? count.toLocaleString() : aside;
  const shownLabels = labels?.slice(0, MAX_LABELS) ?? [];
  const extraLabels = (labels?.length ?? 0) - shownLabels.length;
  const hasBadges = Boolean(badges) || shownLabels.length > 0;

  // Inside a CardGrid the card's height is the grid's arithmetic, not its content. A row of badges
  // that wraps is what that arithmetic cannot see, so a change of the rows' height is the moment to
  // tell the grid how tall this card needs to be.
  const reportFit = useCardFit();
  const textRef = useRef<HTMLDivElement>(null);
  const hasRows = hasBadges || Boolean(actions);
  useEffect(() => {
    const text = textRef.current;
    const card = text?.parentElement;
    if (!reportFit || !hasRows || !text || !card) return;
    const observer = new ResizeObserver(() => {
      const over = text.scrollHeight - text.clientHeight;
      if (over > 0) reportFit(card.offsetHeight + over);
    });
    for (const row of text.children) observer.observe(row);
    return () => observer.disconnect();
  }, [reportFit, hasRows]);

  return (
    <Box
      ref={ref}
      className={`mrx-entity-card mrx-raise${style ? ' mrx-raise-part' : ''}`}
      data-ground={style ? true : undefined}
      title={hoverText}
      style={{ ...(style ? kindColors(style.color) : {}), cursor: onClick ? 'pointer' : undefined } as CSSProperties}
      onClick={onClick}
      {...handlers}
    >
      <Box className={`mrx-entity-card-picture${style ? '' : ' mrx-raise-part'}`} style={{ aspectRatio: String(aspect) }}>
        {src
          ? (
            <>
              {coverWhole && <img className='mrx-entity-card-blur' src={src} alt='' aria-hidden loading='lazy' />}
              <img
                src={src}
                // Decorative: the title sits right under the picture, and a broken
                // image would otherwise print the alt text in the corner, where it
                // reads as a clipped duplicate of that title.
                alt=''
                loading='lazy'
                data-whole={coverWhole || undefined}
                onError={() => setFailed({ url, count: tried + 1 })}
              />
            </>
          )
          : coverArt ?? <Center h='100%'>{icon ?? <HatIdenticon seed={`${kind ?? type ?? ''}:${title}`} label={title} />}</Center>}
        <CardFlip pictures={pictures} at={at} />
        {corner && <Box className='mrx-entity-card-corner' onClick={(event) => event.stopPropagation()}>{corner}</Box>}
      </Box>

      <Box ref={textRef} className='mrx-entity-card-text'>
        <Box className='mrx-entity-card-words'>
          {/* Two lines: a poster is ~150px wide, and one line cuts most titles mid-word. */}
          {href
            ? (
              <Text component={Link} to={href} state={linkState} className='mrx-entity-card-name mrx-entity-card-link'>
                {title}
              </Text>
            )
            : <Text className='mrx-entity-card-name'>{title}</Text>}
          {(facts || word || counted) && (
            <Box className='mrx-entity-card-facts' data-counted={counted ? true : undefined}>
              <span>
                {word && <b>{word}</b>}
                {word && facts && ' '}
                {whole ? <span className='mrx-entity-card-whole'>{facts}</span> : facts}
              </span>
              {counted && <span>{counted}</span>}
            </Box>
          )}
        </Box>

        {hasBadges && (
          <Group className='mrx-entity-card-badges' gap={6}>
            {badges}
            {shownLabels.map((label) => <Badge key={label} size='xs' variant='outline' color='gray'>{label}</Badge>)}
            {extraLabels > 0 && <Badge size='xs' variant='outline' color='gray'>+{extraLabels}</Badge>}
          </Group>
        )}

        {actions && <Group className='mrx-entity-card-actions' gap={6} onClick={(event) => event.stopPropagation()}>{actions}</Group>}
      </Box>
    </Box>
  );
}

/**
 * A card that has not arrived yet: the same picture and lines as
 * `EntityCard`, so the grid keeps its shape while a page is on its way.
 */
export function EntityCardSkeleton() {
  const { aspect } = useCardLook();
  return (
    <Box className='mrx-entity-card' aria-hidden>
      <Skeleton radius={8} height='auto' style={{ aspectRatio: String(aspect) }} />
      <Box className='mrx-entity-card-text'>
        <Skeleton height={12} width='80%' mt={4} />
        <Skeleton height={9} width='50%' mt={8} />
      </Box>
    </Box>
  );
}
