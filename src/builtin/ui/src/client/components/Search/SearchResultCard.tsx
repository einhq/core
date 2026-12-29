import { type ReactNode, useEffect } from 'react';
import { useSignals } from '@preact/signals-react/runtime';
import { useInViewport } from '@mantine/hooks';
import type { SearchResponse } from '@ein/api';
import type { SearchResult } from '../../hooks/useSearch.ts';
import { useAlbumCover } from '../../hooks/useAlbums.ts';
import { entityKindOf } from '../../lib/entity-kind.ts';
import { shq } from '../../lib/shquote.ts';
import { devicesByPath, readDevices } from '../../signals/devices.ts';
import { openRoute } from '../../signals/module-ui.ts';
import { nodeTypeLooks } from '../../signals/node-types.ts';
import { execCommand } from '../../signals/shell-client.ts';
import { deviceFacts, DeviceOnline, devicePicture, DeviceReading } from '../Devices/DeviceCard.tsx';
import { EntityCard } from '../EntityCard/EntityCard.tsx';
import type { CardPicture } from '../EntityCard/CardFlip.tsx';
import { resultFacts } from './resultFacts.ts';

/** Grid shape for a set of result cards. Every kind uses the same card, so one grid holds them all. */
export const RESULT_GRID_COLS = { base: 2, sm: 3, md: 4, lg: 5 };

/** The option of `search` that lists what a kind of thing holds or is seen in; a person's own card keeps to their face. */
const PICTURES_OF: Record<string, string> = { album: '--under', location: '--subject', camera: '--subject' };

/** The pictures in a thing, spread evenly over all of them, for its card to flip through (`EntityCard`'s `flip`). */
export const picturesIn = async (scope: '--under' | '--subject', path: string): Promise<CardPicture[]> => {
  const { results } = await execCommand<SearchResponse>(`search ${scope} ${shq(path)} --kind photo,video --sort time --spread 10`);
  return results.map((picture) => ({ path: picture.path }));
};

/**
 * Where a non-media hit goes when clicked — the page a module gives its node type (`ui.open`) —
 * or null when nothing can show it.
 */
export function searchResultRoute(result: SearchResult): string | null {
  return result.kind === 'document' ? null : openRoute(result.type, result.path);
}

type SearchResultCardProps = {
  result: SearchResult;
  /** Buttons along the card's foot. */
  actions?: ReactNode;
};

/**
 * A search hit that is not media — an album, a person, a recipe, a document.
 *
 * All of them render the shared `EntityCard`, so they are the same size and share one grid in score
 * order. The hit has what the card says: its cover, and the attrs its type's `facts` are read off.
 */
export function SearchResultCard({ result, actions }: SearchResultCardProps) {
  useSignals();
  const look = nodeTypeLooks.value[result.type];
  const scope = PICTURES_OF[result.type] as '--under' | '--subject' | undefined;

  // An album nobody gave a cover shows its first picture, which takes a listing of it to find.
  const { ref, inViewport } = useInViewport();
  const first = useAlbumCover({ path: result.path, hasFilesDir: true }, inViewport && result.type === 'album' && !result.cover);

  // A device's value is not the search's to know.
  const isDevice = result.type === 'device';
  const device = isDevice ? devicesByPath.value.get(result.path) : undefined;
  useEffect(() => {
    if (isDevice && inViewport) readDevices();
  }, [isDevice, inViewport]);

  return (
    <EntityCard
      ref={ref}
      title={result.name}
      // The name is not unique — two albums can share one — so the path stays reachable.
      hoverText={result.path}
      href={searchResultRoute(result) ?? undefined}
      cover={result.cover}
      coverUrl={device ? devicePicture(device, '') : result.cover ? undefined : first.coverUrl}
      coverFallbackUrl={first.coverFallbackUrl}
      coverWhole={look?.coverWhole}
      coverArt={device?.main && <DeviceReading device={device} />}
      corner={device && <DeviceOnline online={device.online} />}
      kind={entityKindOf(result.kind, result.type)}
      type={result.type}
      description={device ? deviceFacts(device) : resultFacts(result)}
      flip={scope && (() => picturesIn(scope, result.path))}
      actions={actions}
    />
  );
}
