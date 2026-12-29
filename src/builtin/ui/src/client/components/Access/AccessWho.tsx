import { Button, Group, Stack, Switch, Text, ThemeIcon, Tooltip } from '@mantine/core';
import { IconEyeOff } from '@tabler/icons-react';
import type { ReactNode } from 'react';
import type { AccessInfo } from '@ein/api';
import { useAccessIds } from '../../hooks/useAccessIds.ts';
import { isHiddenNode, type ShareDraft, unhideExplain } from '../../lib/share.ts';
import { hiddenExplain } from './AccessChip.tsx';
import { PeopleEditor } from './PeopleEditor.tsx';

/** A titled part of the dialog, with `aside` at the right of its title, or under it where there is no room. */
export function AccessSection({ title, aside, children }: { title: ReactNode; aside?: ReactNode; children: ReactNode }) {
  return (
    <Stack gap='xs'>
      <Group gap='xs' justify='space-between'>
        <Text size='md' fw={600}>{title}</Text>
        {aside}
      </Group>
      {children}
    </Stack>
  );
}

/** Whom the Default preset shares with, `as` new things are, and who then owns it. */
export const defaultExplain = (info: AccessInfo, as = 'new things are'): string => {
  const { uid, gid, mode, ownerName, groupName } = info.default;
  if ((mode & 0o077) === 0) return `As ${as}: only the owner can see it`;
  const group = info.groups.find((each) => each.gid === gid);
  const shared = `Shared as ${as}, with ${group?.title ?? group?.groupname ?? groupName ?? `group ${gid}`}`;
  if (uid === info.owner.uid) return shared;
  const owner = info.users.find((user) => user.uid === uid);
  return `${shared}, and owned by ${owner?.title ?? owner?.username ?? ownerName ?? `user ${uid}`}`;
};

/** Whom the All preset shares with. */
export const ACCESS_ALL_EXPLAIN = 'Everyone with an account can see it';

/** A choice that sets the whole draft at once. */
type AccessPresetChoice = { label: string; explain: string; chosen: boolean; choose: () => void };

type AccessWhoProps = {
  info: AccessInfo;
  draft: ShareDraft;
  onDraft: (draft: ShareDraft) => void;
  /** The Hidden switch, which leaves the rest of the draft and the preset chosen as they are. */
  onHide: (draft: ShareDraft) => void;
  presets: AccessPresetChoice[];
  editable: boolean;
  /** Whether the reader may hide it: its owner, or an administrator. */
  mayHide: boolean;
  busy?: boolean;
  /** Said above the people. */
  note?: ReactNode;
};

/**
 * Who may see and change a node, as a draft: its owner — the configured one, when the draft gives it
 * that — and everyone given access, with the presets beside the heading, then the Hidden switch.
 */
export function AccessWho({ info, draft, onDraft, onHide, presets, editable, mayHide, busy = false, note }: AccessWhoProps) {
  const access = useAccessIds();
  // Hidden as stored, or as the draft will make it.
  const hidden = draft.hide ?? isHiddenNode(info);
  const defaultOwner = draft.defaultOwner && info.default.uid !== info.owner.uid ? info.users.find((user) => user.uid === info.default.uid) : undefined;
  const owner = defaultOwner ?? info.owner;

  return (
    <>
      <AccessSection
        title='People with access'
        aside={editable && (
          <Group gap='xs'>
            {presets.map((preset) => (
              <Tooltip key={preset.label} label={preset.explain} withArrow>
                <Button variant={preset.chosen ? 'light' : 'default'} size='compact-sm' aria-pressed={preset.chosen} onClick={preset.choose} disabled={busy}>
                  {preset.label}
                </Button>
              </Tooltip>
            ))}
          </Group>
        )}
      >
        {note}
        <PeopleEditor
          draft={draft}
          onChange={onDraft}
          info={info}
          owner={{
            uid: owner.uid,
            name: owner.title ?? owner.username ?? `user ${owner.uid}`,
            username: owner.username,
            path: owner.path,
            personPath: owner.personPath,
            you: access?.uid === owner.uid,
          }}
          editable={editable}
          showMembers={access?.admin === true}
        />
      </AccessSection>

      {(mayHide || hidden) && (
        <AccessSection title='Hidden'>
          <Group gap='sm' wrap='nowrap'>
            <ThemeIcon size={32} radius='xl' variant='light' color={hidden ? 'grape' : 'gray'} style={{ flex: 'none' }}>
              <IconEyeOff size={18} />
            </ThemeIcon>
            <Text size='sm' style={{ flex: 1, minWidth: 0 }}>{hiddenExplain}{info.type === 'file' ? '' : ', with everything in it'}.</Text>
            <Switch
              checked={hidden}
              disabled={!mayHide || busy}
              onChange={(event) => {
                const next = event.currentTarget.checked;
                onHide({ ...draft, hide: next === isHiddenNode(info) ? undefined : next });
              }}
              aria-label='Hidden'
              style={{ flex: 'none' }}
            />
          </Group>
          {hidden !== isHiddenNode(info) && info.hiddenInside && <Text size='sm' c='dimmed'>{unhideExplain(info.hiddenInside)}</Text>}
        </AccessSection>
      )}
    </>
  );
}
