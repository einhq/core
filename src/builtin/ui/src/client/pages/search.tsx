import {
  BrowsePage,
  type BrowseView,
  CardGrid,
  CardLookProvider,
  hasPills,
  HeaderChoice,
  HeaderChoices,
  InterpretedFilter,
  LabelFacets,
  NameList,
  PageLoader,
  type PillKind,
  RoutePanel,
  SearchInput,
  SearchPills,
  SearchResultCard,
  searchResultRoute,
  TablerIcon,
} from '@ein/ui/components';
import { Alert, Box, Loader, Text } from '@mantine/core';
import { useLocalStorage } from '@mantine/hooks';
import { useSignals } from '@preact/signals-react/runtime';
import { useCallback, useEffect, useMemo } from 'react';
import type { SearchFacetsResponse } from '@ein/api';
import { panelRoute, panelsOf, searchableKinds } from '@ein/ui/signals';
import { TAGS_ROOT } from '@ein/paths';
import { useSearchParams } from 'react-router-dom';
import {
  buildSearchCommand,
  hasAnyFilter,
  type SearchFilters,
  type SearchResult,
  useLazyCommand,
  useLoadMoreSentinel,
  useNodeNames,
  useSearch,
  useSearchBox,
} from '@ein/ui/hooks';
import { filtersFromParams, initialOf, MENTION_KINDS, naturalSearchDetails, paramsFromFilters, splitSubject, textFromFilters } from '@ein/ui/lib';
import { SearchKinds } from '../components/Search/SearchKinds.tsx';
import { SearchLanding } from '../components/Search/SearchLanding.tsx';
import { SearchShelves } from '../components/Search/SearchShelves.tsx';
import { resultFacts } from '../components/Search/resultFacts.ts';
import { forgetSearch, RECENT_SEARCHES_KEY, type RecentSearch, recentSearchesFrom, rememberSearch } from '../lib/recent-searches.ts';

/** Results per page, and how many skeleton cards stand in for the next one. */
const PAGE_SIZE = 60;

/** The recent searches browser storage holds; anything unreadable is no history at all. */
const readRecent = (stored: string | undefined): RecentSearch[] => {
  try {
    return recentSearchesFrom(stored === undefined ? [] : JSON.parse(stored));
  } catch {
    return [];
  }
};

/** What a search asked for, in a few words: the box's text, then its years and its kind. */
const searchLabel = (filters: SearchFilters, text: string, kind: string): string => {
  const years = filters.fromYear !== undefined && filters.toYear !== undefined && filters.fromYear !== filters.toYear
    ? `${filters.fromYear}–${filters.toYear}`
    : String(filters.fromYear ?? filters.toYear ?? '');
  return [text, years, kind].filter(Boolean).join(' · ');
};

/**
 * Search: the things that hold media, rather than the media itself.
 *
 * The kinds core and the installed modules mark `searchable` (`searchableKinds`): devices, and with
 * the archive its albums, people, locations and cameras, the entities a picture hangs off.
 * The pictures are on the Media page, which is the same query pointed at files; splitting them
 * is what lets each side have controls that suit it, instead of one page whose filters are
 * half-relevant whatever you are looking for.
 *
 * Start has the best matches and then a shelf for each kind the answer holds, Cards and List all of
 * it. Kinds stand side by side here and nowhere else, so each has its colour: the row over the
 * answer says which is which and how many there are of each, and narrows the page to one.
 *
 * The box is the Media page's (`useSearchBox`): `@` picks an entity exactly, and the words are
 * read as natural language too — "album summer 2019" is the album kind, a word and a year —
 * each thing understood becoming a chip that can be removed. Only an entity kind a sentence
 * names ("album", "people") chooses a kind here.
 */
export default function SearchPage() {
  useSignals();
  const [searchParams, setSearchParams] = useSearchParams();

  // The URL is the only filter state, so a search is linkable and back/forward
  // work.
  const filters = useMemo(() => filtersFromParams(searchParams), [searchParams]);

  // Nothing asked yet: the landing instead of a search for everything.
  const landing = !hasAnyFilter(filters);

  // What the page finds: core's searchable node types and the installed modules'.
  const findable = searchableKinds.value;
  const allKinds = useMemo(() => findable.map((entry) => entry.kind), [findable]);
  const chosen = filters.kinds?.length === 1 ? filters.kinds[0] : undefined;
  // An `@` resolves to a label, or to a person, location or camera the page finds, or opens a
  // device; an album is a result here, not a filter for it.
  const mentionKinds = useMemo(
    () => MENTION_KINDS.filter((kind) => kind === 'label' || (kind !== 'album' && (allKinds as readonly string[]).includes(kind))),
    [allKinds],
  );

  // Those kinds only. Left unset the command would search files too, and the grid here has no way
  // to show one; with none installed there is nothing to search for.
  const searchKinds = filters.kinds?.length ? filters.kinds : allKinds;
  const searchable = searchKinds.length > 0;
  const { results, loading, error, hasMore, loadMore, outcome } = useSearch({ ...filters, kinds: searchKinds, limit: PAGE_SIZE, enabled: !landing && searchable });

  // The kinds the answer has and the labels it carries, from the same search counted instead of
  // paged: over every kind for the row that narrows it to one, over what is shown for the labels.
  const counted = (kinds: string[]) => landing || kinds.length === 0 ? null : `${buildSearchCommand({ ...filters, kinds }, 1)} --facets`;
  const everything = useLazyCommand<SearchFacetsResponse>(counted(allKinds));
  const narrowed = useLazyCommand<SearchFacetsResponse>(filters.kinds?.length ? counted(filters.kinds) : null);
  useEffect(() => {
    everything.ask();
    narrowed.ask();
  }, [everything.ask, narrowed.ask]);
  const labelFacets = filters.kinds?.length ? narrowed.data : everything.data;
  // Where they could not be counted, the first page still tells which there are.
  const counts = everything.data?.kinds;
  const uncounted = everything.data === null;
  const kinds = useMemo(() => {
    const found = new Map<string, number | undefined>(counts?.map(({ kind, count }) => [kind, count]) ?? (uncounted ? results.map(({ type }) => [type, undefined]) : []));
    return counts || uncounted ? findable.flatMap(({ kind, label }) => found.has(kind) ? [{ kind, label, count: found.get(kind) }] : []) : undefined;
  }, [counts, uncounted, results, findable]);

  // A search for one label gets the modules' part about it (`search.label`): archive's pictures
  // that look like it, which the label's directory names.
  const onlyLabel = filters.tags?.length === 1 ? filters.tags[0] : undefined;

  // The chips hold a subject's path, or a kind and a slug (`person:anna`), which the search
  // answers with the node it resolved to; their names are the nodes' own.
  const resolved = useMemo(() => new Map((outcome?.subjects ?? []).map(({ ref, path }) => [ref, path])), [outcome]);
  const pathOf = useCallback((kind: PillKind, value: string): string | undefined => value.startsWith('/') ? value : resolved.get(`${kind}:${value}`), [resolved]);
  const names = useNodeNames([
    ...(filters.subjects ?? []).flatMap((subject) => {
      const { kind, ref } = splitSubject(subject);
      const path = kind ? pathOf(kind, ref) : ref;
      return path ? [path] : [];
    }),
    ...(filters.under ? [filters.under] : []),
  ]);
  const nameOf = useCallback((kind: PillKind, value: string): string | undefined => {
    const path = pathOf(kind, value);
    return path ? names.get(path) : undefined;
  }, [names, pathOf]);

  // Kept per browser, like a search engine's history: a shared link names its search, this list
  // only what this reader ran. Remembered once the answer is in, so a name the box resolved is in
  // its label; resolving later only relabels it.
  const [recent, setRecent] = useLocalStorage<RecentSearch[]>({ key: RECENT_SEARCHES_KEY, defaultValue: [], deserialize: readRecent });
  const paramsKey = paramsFromFilters(filters).toString();
  const label = searchLabel(
    filters,
    textFromFilters(filters, (kind, value) => kind === 'label' ? value : nameOf(kind, value)).text,
    findable.find(({ kind }) => kind === chosen)?.label ?? '',
  );
  useEffect(() => {
    if (landing || loading || error || !label) return;
    setRecent((stored) => rememberSearch(stored, { params: paramsKey, label }));
  }, [landing, loading, error, paramsKey, label, setRecent]);

  // The tab stays through a change of what is asked.
  const apply = useCallback((next: SearchFilters) => {
    setSearchParams((params) => paramsFromFilters(next, { tab: params.get('tab') ?? undefined }), { replace: true });
  }, [setSearchParams]);
  const natural = useMemo(() => ({ kinds: allKinds }), [allKinds]);
  const box = useSearchBox({ filters, apply, natural });
  const patch = box.patch;

  const pagesAhead = hasMore && !error;
  const sentinelRef = useLoadMoreSentinel(pagesAhead, loading, loadMore);

  // The kind and the order have their own controls; anything else the box produced is worth
  // explaining.
  const filtered = hasAnyFilter({ ...filters, kinds: undefined });
  const details = useMemo(() => naturalSearchDetails(filters, box.interpretation, nameOf), [filters, box.interpretation, nameOf]);
  // What a picture has, which `search` answers for an album through the pictures it holds.
  const pictureFiltered = Boolean(
    filters.subjects?.length || filters.subjectNames?.length || filters.region || filters.tags?.length || filters.fromYear !== undefined ||
      filters.toYear !== undefined,
  );

  // One of a kind stands beside its own only, and need not be told apart by name.
  const body = (view: BrowseView) => {
    if (loading && results.length === 0 && view !== 'start') return <PageLoader label='Searching…' />;
    if (view === 'start') return <SearchShelves filters={filters} results={results} loading={loading} whole={!loading && !hasMore} kinds={kinds} />;
    if (view === 'list') {
      return (
        <>
          <NameList
            items={results}
            itemKey={(result) => result.path}
            line={(result: SearchResult) => ({
              name: result.name,
              href: searchResultRoute(result) ?? undefined,
              fact: resultFacts(result),
              cover: result.cover,
              kind: result.type,
            })}
            group={filters.sort === 'name' ? (result) => initialOf(result.name) : undefined}
            column={330}
          />
          {pagesAhead && <Box ref={sentinelRef} h={1} />}
        </>
      );
    }
    return (
      <CardLookProvider kinds={chosen ? 'ground' : 'word'}>
        {/* The next page is laid out as skeletons before it is asked for, and asked for as they near the viewport. */}
        <CardGrid items={results} itemKey={(result) => result.path} placeholders={pagesAhead ? PAGE_SIZE : 0} placeholderRef={sentinelRef}>
          {(result) => <SearchResultCard result={result} />}
        </CardGrid>
      </CardLookProvider>
    );
  };

  return (
    <BrowsePage
      title='Search'
      pattern='mixed'
      subtitle={<Text size='sm' c='gray.2'>Search by name, date or @mention</Text>}
      startOnly={landing}
      narrowed={Boolean(chosen)}
      look={{ kinds: 'ground' }}
      wideInput
      input={
        <>
          <Box style={{ flex: 1, minWidth: 0 }}>
            <SearchInput
              value={box.text}
              onChange={box.setText}
              mentions={box.mentions}
              onMentionsChange={box.setMentions}
              onCommit={box.commit}
              filters={filters}
              kinds={mentionKinds}
              size='md'
              rightSection={box.parsing ? <Loader size={16} aria-label='Reading' /> : undefined}
              pills={hasPills(filters) ? <SearchPills filters={filters} onPatch={patch} nameOf={nameOf} /> : undefined}
              placeholder='Search, or type @ to pick something by name'
            />
          </Box>
          {filtered && (
            <InterpretedFilter
              details={details}
              note={pictureFiltered
                ? 'People, locations, dates and cameras are what a picture has: an album matches when it holds a picture that does. A label matches an album that carries it or holds a picture that does.'
                : undefined}
            />
          )}
        </>
      }
      choices={
        <HeaderChoices>
          <HeaderChoice
            label='Sort'
            value={filters.sort ?? 'score'}
            onChange={(value) => patch({ sort: value === 'score' ? undefined : value as SearchFilters['sort'] })}
            options={[
              { value: 'score', label: 'Relevance', icon: <TablerIcon name='sparkles' size={18} /> },
              { value: 'name', label: 'Name (A-Z)', icon: <TablerIcon name='sort-ascending-letters' size={18} /> },
              { value: '-time', label: 'Newest first', icon: <TablerIcon name='sort-descending' size={18} /> },
              { value: 'time', label: 'Oldest first', icon: <TablerIcon name='sort-ascending' size={18} /> },
            ]}
          />
        </HeaderChoices>
      }
    >
      {(view) => (
        <>
          {landing && (
            <SearchLanding
              recent={recent}
              onForget={(params) => setRecent((stored) => forgetSearch(stored, params))}
              onClear={() => setRecent([])}
            />
          )}

          {box.unresolved.length > 0 && (
            <Alert color='yellow' mb='md' icon={<TablerIcon name='alert-triangle' size={16} />} onClose={box.dismissUnresolved} withCloseButton>
              No person or location matched {box.unresolved.join(' or ')} — searched as plain text instead.
            </Alert>
          )}

          {!landing && (
            <>
              {error && <Text c='red' mb='md'>{error.message}</Text>}

              {kinds && kinds.length > 1 && (
                <SearchKinds
                  kinds={kinds}
                  total={everything.data?.total}
                  chosen={chosen}
                  onChoose={(kind) => patch({ kinds: kind ? [kind] : undefined })}
                />
              )}

              {labelFacets && (
                <LabelFacets
                  labels={labelFacets.labels}
                  total={labelFacets.total}
                  chosen={filters.tags ?? []}
                  onChoose={(label) => patch({ tags: [...(filters.tags ?? []), label] })}
                />
              )}

              {onlyLabel && panelsOf('search.label').map((panel) => (
                <Box key={panel.id} mb='md'>
                  <RoutePanel path={panelRoute(panel, `${TAGS_ROOT}/${onlyLabel}`)} />
                </Box>
              ))}

              {body(view)}

              {!loading && results.length === 0 && !error && <Text c='dimmed' ta='center' py='xl'>No results found</Text>}
            </>
          )}
        </>
      )}
    </BrowsePage>
  );
}
