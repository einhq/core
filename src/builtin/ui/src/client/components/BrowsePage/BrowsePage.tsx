import { Box, Tabs } from '@mantine/core';
import { type ReactNode, useRef } from 'react';
import { useUrlParam } from '../../hooks/useUrlParam.ts';
import { type CardLook, CardLookProvider } from '../EntityCard/cardLook.tsx';
import { EntityDetailHeader, type EntityDetailHeaderProps } from '../EntityDetail/EntityDetailHeader.tsx';
import { HeaderFilterBar } from '../EntityDetail/HeaderControls.tsx';
import { TablerIcon } from '../Icon/TablerIcon.tsx';

/** What a page of things shows them as: shelves to start from, a card each, or a line each. */
export type BrowseView = 'start' | 'cards' | 'list';

/** A tab a page of things has of its own, after the three: for what waits to become one of them, say. */
export type BrowseTab = {
  /** What `?tab=` says for it. */
  value: string;
  label: string;
  /** A Tabler icon's name. */
  icon: string;
  /** How what it shows is narrowed and ordered: a `HeaderChoices`. The page's box and choices are not there on it. */
  choices?: ReactNode;
  content: ReactNode;
};

const TABS: { view: BrowseView; label: string; icon: string }[] = [
  { view: 'start', label: 'Start', icon: 'home' },
  { view: 'cards', label: 'Cards', icon: 'layout-grid' },
  { view: 'list', label: 'List', icon: 'list' },
];

export type BrowsePageProps = Omit<EntityDetailHeaderProps, 'tabs' | 'controls' | 'edge' | 'flowContent'> & {
  /** The box that narrows the page, a `ListFilterInput` mostly, and what belongs beside it. */
  input: ReactNode;
  /** The box is a search box, which wants more width. */
  wideInput?: boolean;
  /** How the things are narrowed and ordered, beside the box: a `HeaderChoices`. */
  choices?: ReactNode;
  /** The box or the choices narrow it to some: the Start tab then shows those, as cards, instead of its shelves. */
  narrowed?: boolean;
  /** Only the Start tab, while there is nothing for the others to show. */
  startOnly?: boolean;
  /** Tabs of the page's own, after List. They are there with `startOnly` too. */
  extraTabs?: readonly BrowseTab[];
  /** What the cards of the page have in common. */
  look?: Partial<CardLook>;
  /** Draws what is under the header on Start, Cards and List. */
  children: (view: BrowseView) => ReactNode;
};

/**
 * A page of things of one kind, or of a search: its header, whose tabs are Start, Cards and List,
 * with the box and the choices at their right, and what the chosen one shows. The tab is in the
 * address (`?tab=`), so a link and the way back come to the same one; Start is the page without it.
 * A page may have tabs of its own after them (`extraTabs`), each with its own choices.
 */
export function BrowsePage({ input, wideInput, choices, narrowed, startOnly, extraTabs = [], look, children, ...header }: BrowsePageProps) {
  const [tab, setTab] = useUrlParam('tab');
  const chosen: BrowseView = !startOnly && (tab === 'cards' || tab === 'list') ? tab : 'start';
  const extra = extraTabs.find((entry) => entry.value === tab);
  const view = chosen === 'start' && narrowed && !startOnly ? 'cards' : chosen;

  const page = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const choose = (next: string | null) => {
    // A tab begins at its top, however far down the one before it was read: right under the header, folded as it is.
    const header = page.current?.querySelector('[data-sticky]');
    const under = header && content.current ? content.current.getBoundingClientRect().top - header.getBoundingClientRect().bottom : 0;
    if (under < 0) globalThis.scrollBy({ top: under, behavior: 'instant' });
    setTab(next === 'start' ? '' : next ?? '');
  };

  return (
    <Tabs ref={page} value={extra?.value ?? chosen} onChange={choose}>
      <EntityDetailHeader
        {...header}
        flowContent
        tabs={
          <Tabs.List className='mrx-browse-tabs'>
            {TABS.filter((entry) => entry.view === 'start' || !startOnly).map((entry) => (
              <Tabs.Tab key={entry.view} value={entry.view} aria-label={entry.label} leftSection={<TablerIcon name={entry.icon} size={16} />}>{entry.label}</Tabs.Tab>
            ))}
            {extraTabs.map((entry) => (
              <Tabs.Tab key={entry.value} value={entry.value} aria-label={entry.label} leftSection={<TablerIcon name={entry.icon} size={16} />}>{entry.label}</Tabs.Tab>
            ))}
          </Tabs.List>
        }
        controls={extra
          ? extra.choices && <HeaderFilterBar key={extra.value}>{extra.choices}</HeaderFilterBar>
          : <HeaderFilterBar wide={wideInput} input={input}>{choices}</HeaderFilterBar>}
      />
      <Box ref={content} px='md' py='lg' className='mrx-browse'>
        <CardLookProvider {...look}>{extra ? extra.content : children(view)}</CardLookProvider>
      </Box>
    </Tabs>
  );
}
