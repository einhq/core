import { Alert, Button, Group, Radio, Stack, Text } from '@mantine/core';
import { IconAlertCircle, IconEye, IconEyeOff, IconLock, IconLockAccess, IconLockOpen } from '@tabler/icons-react';
import { useSignals } from '@preact/signals-react/runtime';
import { useEffect, useState } from 'react';
import type { AccessInfo, AccessSetResult } from '@ein/api';
import type { MediaSelection } from '../../hooks/useMediaSelection.ts';
import { useAccessIds } from '../../hooks/useAccessIds.ts';
import { useShare } from '../../hooks/useShare.ts';
import { focusToReturnTo } from '../../lib/focus-return.ts';
import { countOf } from '../../lib/count-of.ts';
import { buildReferenceCommand, buildShareCommand, openingDraft, type ShareDraft } from '../../lib/share.ts';
import { shq } from '../../lib/shquote.ts';
import type { MediaItem } from '../../signals/album.ts';
import { notify } from '../../signals/notify.ts';
import { noteSharingChanged } from '../../signals/share.ts';
import { isHiddenMedia, isOwnPrivateMedia, makeNotPrivate, mayHide, mayMakePrivate, openMakePrivateFrom, setHidden } from '../../signals/private-media.ts';
import { execCommand } from '../../signals/shell-client.ts';
import { PageLoader } from '../Layout/PageLoader.tsx';
import { Dialog, DialogActions } from '../Surface/Dialog.tsx';
import { SelectionActionButton } from '../MediaGrid/SelectionActionButton.tsx';
import { PeopleEditor } from './PeopleEditor.tsx';
import { AccessSection } from './AccessWho.tsx';

/** What the selection is called: photos, videos, or items when it mixes kinds. */
const nounFor = (items: MediaItem[], count: number): string => {
  const kinds = new Set(items.map((item) => item.type));
  const [one, many] = kinds.size === 1 && kinds.has('photo') ? ['photo', 'photos'] : kinds.size === 1 && kinds.has('video') ? ['video', 'videos'] : ['item', 'items'];
  return countOf(count, one, many);
};

/** Only the owner: what "their own access" starts from for media that had none. */
const PRIVATE: ShareDraft = { mode: 0o700, grants: [] };

type Choice = 'album' | 'own';

type AccessItemsModalProps = {
  opened: boolean;
  onClose: () => void;
  /** The album the media is in, whose access they take or leave. */
  album: { path: string; title: string };
  items: MediaItem[];
  onSaved?: () => void;
};

/**
 * Chosen media inside an album, with the album's access or with access of their own: then they keep
 * it when the album's changes, and the album's link does not open them (`access-set --pin
 * --drop-links`). The album's own dialog lists what has its own access, to put back.
 */
function AccessItemsModal({ opened, onClose, album, items, onSaved }: AccessItemsModalProps) {
  const access = useAccessIds();
  // The album's access: whom the editor can add, and what "the same access as the album" means.
  const { info, loading, error } = useShare(album.path, opened);
  const paths = items.map((item) => item.path);
  const noun = nounFor(items, items.length);

  const [choice, setChoice] = useState<Choice>('album');
  const [draft, setDraft] = useState<ShareDraft>(PRIVATE);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  // Opened on media that all have their own access, the editor starts from the first one's.
  useEffect(() => {
    if (!opened || !info || paths.length === 0) return;
    if (!items.every((item) => item.pinned)) {
      setChoice('album');
      setDraft(PRIVATE);
      return;
    }
    setChoice('own');
    execCommand<AccessInfo>(`access-info ${shq(paths[0])}`)
      .then((first) => setDraft(openingDraft(first)))
      .catch(() => setDraft(PRIVATE));
  }, [opened, info, paths.join('\n')]);

  useEffect(() => {
    if (!opened) setFailure(null);
  }, [opened]);

  const save = async () => {
    setBusy(true);
    setFailure(null);
    try {
      const command = choice === 'album' ? buildReferenceCommand(paths, album.path) : buildShareCommand(paths, draft, { pin: true, dropLinks: true });
      const result = await execCommand<AccessSetResult>(command);
      noteSharingChanged(album.path);
      if (result.failed > 0) {
        setFailure(`${countOf(result.failed, 'item', 'items')} were left as they were: you cannot change them.`);
        return;
      }
      notify({
        message: choice === 'album' ? `${noun} now ${one ? 'has' : 'have'} the same access as the album` : `${noun} now ${one ? 'has its' : 'have their'} own access`,
      });
      onSaved?.();
      onClose();
    } catch (err) {
      setFailure(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const viaLink = (info?.links.length ?? 0) > 0;
  // One picture is "it", more are "they".
  const one = items.length === 1;

  return (
    <Dialog opened={opened} onClose={onClose} title={`Access to ${noun}`} subtitle={`In “${album.title}”`} icon='lock-access' pattern='media' size='lg'>
      {loading && !info && <PageLoader />}
      {error && (
        <Alert color='red' icon={<IconAlertCircle size={16} />}>
          {error.message}
        </Alert>
      )}
      {info && (
        <Stack gap='lg'>
          <Radio.Group value={choice} onChange={(value) => setChoice(value as Choice)}>
            <Stack gap='sm'>
              <Radio.Card value='album' p='md' radius='md'>
                <Group wrap='nowrap' align='flex-start'>
                  <Radio.Indicator />
                  <Stack gap={2}>
                    <Text size='sm' fw={500}>Same access as the album</Text>
                    <Text size='xs' c='dimmed'>
                      Whoever can see “{album.title}” can see {one ? 'it' : 'them'}
                      {viaLink ? ', and so can anyone with its link' : ''}. When the album's access changes, {one ? 'it changes' : 'they change'} with it.
                    </Text>
                  </Stack>
                </Group>
              </Radio.Card>
              <Radio.Card value='own' p='md' radius='md'>
                <Group wrap='nowrap' align='flex-start'>
                  <Radio.Indicator />
                  <Stack gap={2}>
                    <Text size='sm' fw={500}>{one ? 'Its' : 'Their'} own access</Text>
                    <Text size='xs' c='dimmed'>
                      Only those you choose below. {one ? 'It keeps' : 'They keep'} this when the album's access changes, and the album's link does not open{' '}
                      {one ? 'it' : 'them'}.
                    </Text>
                  </Stack>
                </Group>
              </Radio.Card>
            </Stack>
          </Radio.Group>

          {choice === 'own' && (
            <AccessSection title='People with access'>
              <PeopleEditor
                draft={draft}
                onChange={setDraft}
                info={info}
                count={items.length}
                editable
                showMembers={access?.admin === true}
              />
            </AccessSection>
          )}

          {failure && (
            <Alert color='yellow' icon={<IconAlertCircle size={16} />}>
              {failure}
            </Alert>
          )}
        </Stack>
      )}
      <DialogActions>
        <Button variant='default' onClick={onClose}>Cancel</Button>
        <Button loading={busy} disabled={!info} onClick={save}>Save</Button>
      </DialogActions>
    </Dialog>
  );
}

/**
 * The selection bar's Access: chosen media in an album, with its access or apart. Offered only for
 * media that lives in the album; a picture filed here by a link lives in another, whose access it
 * has.
 */
export function AccessSelectionAction({ selection, items, album }: { selection: MediaSelection; items: MediaItem[]; album: { path: string; title: string } }) {
  const [opened, setOpened] = useState(false);
  const selected = items.filter((item) => selection.selected.has(item.path));
  const inside = selected.length > 0 && selected.every((item) => !item.memberPath && item.path.startsWith(`${album.path}/`));

  return (
    <>
      <SelectionActionButton icon={<IconLockAccess size={14} />} onClick={() => setOpened(true)} disabled={!inside}>
        Access
      </SelectionActionButton>
      <AccessItemsModal opened={opened} onClose={() => setOpened(false)} album={album} items={selected} onSaved={selection.clear} />
    </>
  );
}

/**
 * What a page gives the selection bar's Make private and Hide, to change its list in place rather
 * than read it again: `expand` the paths a change takes, a stack's members with its front, say,
 * and `onApplied` told the paths once changed, to update or drop what it shows. Given `onApplied`,
 * the selection stays as it is.
 */
export type SelectionChangeProps = {
  expand?: (selected: MediaItem[]) => Promise<string[]>;
  onApplied?: (paths: string[]) => void | Promise<void>;
};

/** The paths a change to `selected` takes: as `expand` answers, else their own. */
const pathsFor = async (selected: MediaItem[], expand?: SelectionChangeProps['expand']): Promise<string[]> =>
  expand ? [...new Set(await expand(selected))] : selected.map((item) => item.path);

/**
 * The selection bar's Make private: the chosen media made its owner's alone. When all of it is
 * private already it is Make not private, which shares each like what holds it, its album, again.
 */
export function PrivateSelectionAction({ selection, items, expand, onApplied }: { selection: MediaSelection; items: MediaItem[] } & SelectionChangeProps) {
  useSignals();
  const [busy, setBusy] = useState(false);
  if (!mayMakePrivate()) return null;
  const selected = items.filter((item) => selection.selected.has(item.path));
  const allPrivate = selected.length > 0 && selected.every((item) => isOwnPrivateMedia(item.ownership));
  const done = async (paths: string[]) => {
    if (onApplied) await onApplied(paths);
    else selection.clear();
  };

  if (allPrivate) {
    const unprivate = async () => {
      setBusy(true);
      try {
        const paths = await pathsFor(selected, expand);
        await makeNotPrivate(paths, { inPlace: onApplied !== undefined });
        await done(paths);
      } finally {
        setBusy(false);
      }
    };
    return (
      <SelectionActionButton icon={<IconLockOpen size={14} />} onClick={() => void unprivate()} loading={busy}>
        Make not private
      </SelectionActionButton>
    );
  }

  const shared = selected.filter((item) => !isOwnPrivateMedia(item.ownership));
  const open = async () => {
    // Before the wait: by then the menu item pressed is gone, and a button that loads has lost focus.
    const returnTo = focusToReturnTo();
    setBusy(true);
    try {
      const paths = await pathsFor(shared, expand);
      openMakePrivateFrom(returnTo, {
        paths,
        // Counted as changed: a stack's members with its front.
        noun: paths.length === 1 ? `this ${nounFor(shared, 1).replace(/^1 /, '')}` : nounFor(shared, paths.length),
        inPlace: onApplied !== undefined,
        onDone: () => void done(paths),
      });
    } finally {
      setBusy(false);
    }
  };
  return (
    <SelectionActionButton icon={<IconLock size={14} />} disabled={shared.length === 0} onClick={() => void open()} loading={busy}>
      Make private
    </SelectionActionButton>
  );
}

/**
 * The selection bar's Hide: the chosen media hidden, its sharing as it is, so it shows only while a
 * sign-in shows hidden things. When all of it is hidden already it is Unhide. Offered for what the
 * reader may hide, its own or as an administrator, and done to that alone.
 */
export function HiddenSelectionAction({ selection, items, expand, onApplied }: { selection: MediaSelection; items: MediaItem[] } & SelectionChangeProps) {
  useSignals();
  const [busy, setBusy] = useState(false);
  const selected = items.filter((item) => selection.selected.has(item.path) && mayHide(item.ownership));
  if (!mayMakePrivate() || selected.length === 0) return null;
  const allHidden = selected.every((item) => isHiddenMedia(item.ownership));
  const change = async () => {
    setBusy(true);
    try {
      const paths = await pathsFor(selected.filter((item) => isHiddenMedia(item.ownership) === allHidden), expand);
      if (!await setHidden(paths, !allHidden, { inPlace: onApplied !== undefined })) return;
      if (onApplied) await onApplied(paths);
      else selection.clear();
    } finally {
      setBusy(false);
    }
  };
  return (
    <SelectionActionButton icon={allHidden ? <IconEye size={14} /> : <IconEyeOff size={14} />} onClick={() => void change()} loading={busy}>
      {allHidden ? 'Unhide' : 'Hide'}
    </SelectionActionButton>
  );
}
