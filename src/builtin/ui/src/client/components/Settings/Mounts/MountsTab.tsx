import { ActionIcon, Alert, Box, Button, Paper, Stack, Switch, Text, Title, Tooltip } from '@mantine/core';
import { IconAlertTriangle, IconChevronLeft, IconPlus } from '@tabler/icons-react';
import { useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useElementWidth } from '../../../hooks/useElementWidth.ts';
import { usePersistedState } from '../../../hooks/usePersistedState.ts';
import { usePhone } from '../../../hooks/usePhone.ts';
import { matchesText } from '../../../lib/text-match.ts';
import { EmptyState } from '../../EmptyState/EmptyState.tsx';
import { PageLoader } from '../../Layout/PageLoader.tsx';
import { fillWindow, ListFrame, ListRow, PaneScroll, SPLIT_MIN_WIDTH } from '../ListDetail.tsx';
import { MountEditor } from './MountEditor.tsx';
import { isRemote, MountAvatar, MountPanel, MountState } from './MountPanel.tsx';
import { useMounts } from './useMounts.ts';

/** The history state of a mount opened from the list where they take turns, so going back to the list pops it. */
const OPENED = { mountOpened: true };

/**
 * The folders of other machines mounted in EiN, as the Settings page's Mounts tab: a list beside
 * the open one, laid out as Users and Groups are. What is open lives in the URL (`mount`, `new=1`).
 * EiN's own mounts are listed when asked for, and only shown.
 */
export function MountsTab() {
  const { mounts, problems, loading, error, run } = useMounts();
  const [widthRef, width] = useElementWidth<HTMLDivElement>();
  const narrow = width < SPLIT_MIN_WIDTH;
  const flat = usePhone();
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const [own, setOwn] = usePersistedState<'true' | 'false'>('settings.mounts.own', 'false');
  const [filter, setFilter] = useState('');

  const creating = params.get('new') === '1';
  const named = creating ? null : params.get('mount');
  const firstLoad = loading && mounts.length === 0;
  const opened = (location.state as { mountOpened?: unknown } | null)?.mountOpened === true;

  const go = (place: { mount?: string; creating?: boolean }, push = false) => {
    const next = new URLSearchParams({ tab: 'mounts' });
    if (place.mount) next.set('mount', place.mount);
    if (place.creating) next.set('new', '1');
    setParams(next, push ? { state: OPENED } : { replace: true, state: opened && (place.mount || place.creating) ? OPENED : null });
  };
  const backToList = () => (opened ? navigate(-1) : go({}));

  const listed = mounts.filter((mount) => isRemote(mount) || own === 'true' || mount.path === named)
    .sort((a, b) => Number(isRemote(b)) - Number(isRemote(a)) || a.path.localeCompare(b.path));
  const selected = mounts.find((mount) => mount.path === named) ?? (!narrow && !creating ? listed[0] : undefined);
  const detailAlone = narrow && (creating || selected !== undefined || (firstLoad && named !== null));

  const usedKeys = [...new Set(mounts.flatMap(({ saved }) => saved?.key ? [saved.key] : []))];

  const list = (
    <ListFrame
      what='mounts'
      filter={filter}
      onFilter={setFilter}
      loading={firstLoad}
      scrolls={!narrow}
      action={
        <Tooltip label='New mount'>
          <ActionIcon size='input-sm' aria-label='New mount' disabled={creating} onClick={() => go({ creating: true }, narrow)}>
            <IconPlus size={18} />
          </ActionIcon>
        </Tooltip>
      }
      rows={listed.filter((mount) => matchesText([mount.path, mount.source], filter)).map((mount) => (
        <ListRow
          key={mount.path}
          selected={!creating && mount.path === selected?.path}
          onClick={() => go({ mount: mount.path }, narrow)}
          avatar={<MountAvatar mount={mount} size={36} />}
          title={mount.path}
          subtitle={mount.source ?? mount.saved?.host ?? mount.type}
          aside={<MountState mount={mount} problems={problems} />}
        />
      ))}
      footer={<Switch size='sm' label="Show EiN's own mounts" checked={own === 'true'} onChange={(event) => setOwn(event.currentTarget.checked ? 'true' : 'false')} />}
    />
  );

  const content = firstLoad ? <PageLoader label='Loading mounts…' /> : creating
    ? (
      <Stack gap='lg'>
        <Box>
          <Title order={3}>New mount</Title>
          <Text size='sm' c='dimmed'>Shows a folder of another machine, such as a NAS, in EiN over SFTP. The files stay on that machine.</Text>
        </Box>
        <MountEditor taken={mounts.map(({ path }) => path)} usedKeys={usedKeys} run={run} onSaved={(path) => go({ mount: path })} onCancel={backToList} />
      </Stack>
    )
    : selected
    ? <MountPanel key={selected.path} mount={selected} problems={problems} usedKeys={usedKeys} run={run} onRemoved={backToList} />
    : (
      <EmptyState title='Nothing mounted yet' actions={<Button leftSection={<IconPlus size={16} />} onClick={() => go({ creating: true })}>New mount</Button>}>
        Mount a folder of another machine, such as a NAS, to use its files in EiN.
      </EmptyState>
    );

  const detail = (
    <Paper withBorder={!flat} bg={flat ? 'transparent' : undefined} radius='md' className='mrx-settings-detail'>
      <PaneScroll key={creating ? '\0new' : selected?.path} scrolls={!narrow}>
        <Box p={flat ? 0 : narrow ? 'md' : 'lg'}>{content}</Box>
      </PaneScroll>
    </Paper>
  );

  return (
    <Stack ref={widthRef} gap='lg'>
      {error && <Alert color='red' variant='light' icon={<IconAlertTriangle size={16} />}>{error.message}</Alert>}
      {detailAlone
        ? (
          <Stack gap='sm'>
            <Box>
              <Button variant='subtle' color='gray' size='compact-sm' leftSection={<IconChevronLeft size={16} />} onClick={backToList}>All mounts</Button>
            </Box>
            {detail}
          </Stack>
        )
        : narrow
        ? list
        : <div ref={fillWindow} className='mrx-settings-split'>{list}{detail}</div>}
    </Stack>
  );
}
