import { Alert, Text } from '@mantine/core';
import {
  BrowsePage,
  type BrowseView,
  CardGrid,
  DeviceCard,
  EmptyState,
  HeaderChoice,
  HeaderChoices,
  HeaderStats,
  ListFilterInput,
  NameList,
  PageLoader,
  RoutePanel,
  Shelf,
  TablerIcon,
} from '@ein/ui/components';
import { compareNames, countOf, matchesText } from '@ein/ui/lib';
import { usePersistedState, usePolledCommand, useUrlParam } from '@ein/ui/hooks';
import { panelRoute, panelsOf } from '@ein/ui/signals';
import type { DeviceSummary } from '@ein/api';
import { useMemo } from 'react';
import { devicePicture } from '../components/Devices/DeviceCard.tsx';
import { deviceClassLook } from '../lib/device-classes.ts';
import { readingText } from '../lib/device-format.ts';

type Scope = 'all' | 'online';
type DeviceSort = 'name' | 'recent';

/** The devices of each class, the class with most of them first. */
const byClass = (devices: readonly DeviceSummary[]): { title: string; devices: DeviceSummary[] }[] =>
  [...Map.groupBy(devices, (device) => deviceClassLook(device.class).title)]
    .map(([title, of]) => ({ title, devices: of }))
    .toSorted((a, b) => b.devices.length - a.devices.length || compareNames(a.title, b.title));

/**
 * Every device under `/dev` the reader may see: a shelf for each class of them, all of them as cards
 * with what each reads now, or as a list. The header carries the modules' `devices.header` panels,
 * beside the filters: the devices module's hosts found on the network.
 */
export default function DevicesPage() {
  const [search, setSearch] = useUrlParam('q');
  const [scope, setScope] = usePersistedState<Scope>('devices.list.scope', 'all');
  const [sortBy, setSortBy] = usePersistedState<DeviceSort>('devices.list.sort', 'name');
  const { data, loading, error } = usePolledCommand<DeviceSummary[]>('devices');
  const devices = useMemo(() => data ?? [], [data]);
  // A new frame each time the list is read again.
  const readAt = useMemo(() => String(Date.now()), [data]);

  const shown = useMemo(() => {
    const matching = devices.filter((device) =>
      (scope === 'all' || device.online === true) &&
      matchesText([device.label, device.name, device.class, device.model, device.manufacturer], search)
    );
    if (sortBy === 'recent') return matching.toSorted((a, b) => (b.lastAt ?? '').localeCompare(a.lastAt ?? ''));
    return matching.toSorted((a, b) => compareNames(a.label, b.label));
  }, [devices, scope, search, sortBy]);
  const online = devices.filter((device) => device.online === true).length;

  const card = (device: DeviceSummary) => <DeviceCard device={device} readAt={readAt} />;
  const keyOf = (device: DeviceSummary) => device.name;

  const body = (view: BrowseView) => {
    if (loading && !data) return <PageLoader />;
    if (data && devices.length === 0) {
      return (
        <EmptyState title='No devices yet'>
          Devices appear here when a driver finds them, or when someone makes one with device-create.
        </EmptyState>
      );
    }
    if (data && shown.length === 0) return <Text c='dimmed' ta='center' py='xl'>{search ? 'No devices found' : 'No device is online'}</Text>;
    if (view === 'start') {
      return byClass(shown).map(({ title, devices }) => <Shelf key={title} title={title} total={devices.length} items={devices} itemKey={keyOf}>{card}</Shelf>);
    }
    if (view === 'cards') return <CardGrid items={shown} itemKey={keyOf}>{card}</CardGrid>;
    return (
      <NameList
        items={shown}
        itemKey={keyOf}
        line={(device) => ({
          name: device.label,
          href: `/devices/${encodeURIComponent(device.name)}`,
          fact: device.online === false ? 'offline' : device.main && `${device.main.label} ${readingText(device.main.value, device.main.unit)}`,
          coverUrl: devicePicture(device, readAt),
        })}
        column={330}
      />
    );
  };

  return (
    <BrowsePage
      title='Devices'
      pattern='device'
      meta={<HeaderStats items={loading ? undefined : [countOf(devices.length, 'device', 'devices'), `${online} online`]} />}
      narrowed={Boolean(search)}
      input={<ListFilterInput value={search} onChange={setSearch} what='devices' />}
      choices={
        <>
          {panelsOf('devices.header').map((panel) => <RoutePanel key={panel.id} path={panelRoute(panel)} loading={null} failed={null} />)}
          <HeaderChoices>
            <HeaderChoice
              label='Show'
              variant='segmented'
              value={scope}
              onChange={(next) => setScope(next as Scope)}
              options={[
                { label: 'All', value: 'all', icon: <TablerIcon name='plug' size={18} /> },
                { label: 'Online', value: 'online', icon: <TablerIcon name='wifi' size={18} /> },
              ]}
            />
            <HeaderChoice
              label='Sort'
              value={sortBy}
              onChange={(next) => setSortBy(next as DeviceSort)}
              options={[
                { value: 'name', label: 'Name (A-Z)', icon: <TablerIcon name='sort-ascending-letters' size={18} /> },
                { value: 'recent', label: 'Latest value', icon: <TablerIcon name='clock' size={18} /> },
              ]}
            />
          </HeaderChoices>
        </>
      }
    >
      {(view) => (
        <>
          {error && <Alert icon={<TablerIcon name='alert-circle' size={16} />} color='red' mb='lg'>{error.message}</Alert>}
          {body(view)}
        </>
      )}
    </BrowsePage>
  );
}
