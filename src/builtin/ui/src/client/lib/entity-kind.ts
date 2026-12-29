/**
 * What a card stands for, and how it says so before its title is read.
 *
 * One vocabulary rather than an icon per page and a badge colour per page: the
 * search grid mixes every kind in a single grid, so an album only reads as an
 * album at a glance if it is the same icon and the same hue everywhere it
 * appears — in the ground a card's words stand on, in the hats a coverless card
 * falls back to, and in the choice of what to show. A module's own kinds, which
 * are not here, have the icon and colour its `nodeTypes` name (`kindStyleOf`).
 *
 * Colours are Mantine palette names rather than raw values so the same name
 * drives a `Badge`, a `ThemeIcon` and a card's own CSS variables. They are
 * picked to stay apart from each other on a near-black surface, and the dark
 * shade is dark enough that white on it stays legible.
 */
import { IconCamera, IconFileText, IconMapPin, IconMusic, IconPhoto, IconPlug, IconQuestionMark, IconRoute, IconSparkles, IconUser } from '@tabler/icons-react';

export type EntityKind = 'album' | 'suggested' | 'person' | 'location' | 'camera' | 'device' | 'track' | 'audio' | 'document' | 'other';

export type EntityKindStyle = {
  /** Human name: "Album". */
  label: string;
  /** Mantine palette name. */
  color: string;
  icon: typeof IconPhoto;
};

/** Named `…_STYLES` because `ENTITY_KINDS` already names the search filter vocabulary. */
export const ENTITY_KIND_STYLES: Record<EntityKind, EntityKindStyle> = {
  // The navbar's Albums glyph, so the page and the menu name the same thing.
  album: { label: 'Album', color: 'blue', icon: IconPhoto },
  // What made it, not what it holds: a suggested album is an album the
  // clusterer proposed, and whether to trust its grouping is the first thing
  // to know about it.
  suggested: { label: 'Suggested album', color: 'violet', icon: IconSparkles },
  person: { label: 'Person', color: 'grape', icon: IconUser },
  location: { label: 'Location', color: 'teal', icon: IconMapPin },
  camera: { label: 'Camera', color: 'green', icon: IconCamera },
  device: { label: 'Device', color: 'orange', icon: IconPlug },
  track: { label: 'Track', color: 'cyan', icon: IconRoute },
  audio: { label: 'Audio', color: 'pink', icon: IconMusic },
  document: { label: 'Document', color: 'lime', icon: IconFileText },
  other: { label: 'Item', color: 'gray', icon: IconQuestionMark },
};

/**
 * A kind's colour, as the CSS variables what is drawn in it reads: `--mrx-kind-hue`, light enough for
 * a word or a glyph on the page, and `--mrx-kind-deep`, for what white stands on. Yellow's own dark
 * shades are a device's orange, so it is darkened from its own.
 */
export const kindColors = (color: string): Record<string, string> => ({
  '--mrx-kind-hue': `var(--mantine-color-${color}-4)`,
  '--mrx-kind-deep': color === 'yellow' ? '#a87300' : `var(--mantine-color-${color}-8)`,
});

/** The kind's solid fill, under a white glyph. */
export const kindFill = (kind: EntityKind): string => `var(--mantine-color-${ENTITY_KIND_STYLES[kind].color}-8)`;

/** The same hue, lightened, for a glyph on the page. */
export const kindGlyph = (kind: EntityKind): string => `var(--mantine-color-${ENTITY_KIND_STYLES[kind].color}-4)`;

/**
 * The kind behind a search hit.
 *
 * `type` is the node type and only decides the ones `kind` does not name; an
 * audio hit is a file node, so a bare `type === 'file'` would otherwise swallow
 * it and say nothing about what is in it.
 */
export const entityKindOf = (kind?: string, type?: string): EntityKind => {
  if (kind && kind in ENTITY_KIND_STYLES && kind !== 'other') return kind as EntityKind;
  if (kind === 'file' || type === 'file') return 'document';
  return 'other';
};
