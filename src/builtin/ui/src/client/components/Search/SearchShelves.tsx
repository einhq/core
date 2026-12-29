import type { SearchResponse } from '@ein/api';
import { useLazyCommand } from '../../hooks/useLazyCommand.ts';
import { buildSearchCommand, type SearchFilters, type SearchResult } from '../../hooks/useSearch.ts';
import { paramsFromFilters } from '../../lib/search-params.ts';
import { CardLookProvider } from '../EntityCard/cardLook.tsx';
import { KindIcon } from '../Icon/KindIcon.tsx';
import { PageLoader } from '../Layout/PageLoader.tsx';
import { Shelf } from '../Shelf/Shelf.tsx';
import { SearchResultCard } from './SearchResultCard.tsx';

/** How many of the best matches, whatever they are, stand first; and how many of one kind its own shelf has. */
const BEST = 14;
const OF_KIND = 18;

type SearchShelvesProps = {
  filters: SearchFilters;
  /** The answer's first page, in its order. */
  results: readonly SearchResult[];
  loading: boolean;
  /** That page is all of it, so a kind's shelf is of it and asks nothing more. */
  whole: boolean;
  /** The kinds the answer has, and how many of each where they could be counted; undefined until they are. */
  kinds: readonly { kind: string; label: string; count?: number }[] | undefined;
};

/** What a search found, as shelves: the best of it, when words ranked it, then each kind it holds. */
export function SearchShelves({ filters, results, loading, whole, kinds }: SearchShelvesProps) {
  const mixed = Boolean(filters.query) && (kinds?.length ?? 2) > 1;
  if (!mixed && !kinds) return <PageLoader label='Searching…' />;
  return (
    <>
      {mixed && (
        <CardLookProvider kinds='word'>
          <Shelf title='Best matches' items={loading && results.length === 0 ? undefined : results.slice(0, BEST)} itemKey={(result) => result.path}>
            {(result) => <SearchResultCard result={result} />}
          </Shelf>
        </CardLookProvider>
      )}
      {kinds?.map(({ kind, label, count }) => (
        <KindShelf
          key={kind}
          kind={kind}
          label={label}
          total={count}
          filters={filters}
          known={whole ? results.filter((result) => result.type === kind) : undefined}
        />
      ))}
    </>
  );
}

function KindShelf({ kind, label, total, filters, known }: { kind: string; label: string; total?: number; filters: SearchFilters; known?: SearchResult[] }) {
  const of = { ...filters, kinds: [kind] };
  const { data, ask } = useLazyCommand<SearchResponse>(known ? null : buildSearchCommand(of, OF_KIND));
  return (
    <Shelf
      title={label}
      total={total}
      href={`/search?${paramsFromFilters(of, { tab: 'cards' })}`}
      icon={<KindIcon kind={kind} />}
      items={known?.slice(0, OF_KIND) ?? (data === null ? [] : data?.results)}
      itemKey={(result) => result.path}
      onNear={ask}
    >
      {(result) => <SearchResultCard result={result} />}
    </Shelf>
  );
}
