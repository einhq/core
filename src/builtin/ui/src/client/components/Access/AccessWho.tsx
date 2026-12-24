import { Button, Group, Stack, Switch, Text, Tooltip } from '@mantine/core';
import type { ReactNode } from 'react';
import type { AccessInfo } from '@ein/api';
import { useAccessIds } from '../../hooks/useAccessIds.ts';
import { isHiddenNode, type ShareDraft, type Visibility } from '../../lib/share.ts';
import { hiddenExplain, VISIBILITY, VisibilityBadge } from './AccessChip.tsx';
import { PeopleEditor } from './PeopleEditor.tsx';

/** A titled part of the dialog. */
export function AccessSection({ title, aside, children }: { title: ReactNode; aside?: ReactNode; children: ReactNode }) {
  return (
    <Stack gap='xs'>
      <Group gap='xs' justify='space-between' wrap='nowrap'>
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

/** A choice that sets the whole draft at once. */
type AccessPresetChoice = { label: string; explain: string; chosen: boolean; choose: () => void };

type AccessWhoProps = {
  info: AccessInfo;
  draft: ShareDraft;
  onDraft: (draft: ShareDraft) => void;
  /** The Hidden switch, which leaves the rest of the draft and the preset chosen as they are. */
  onHide: (draft: ShareDraft) => void;
  visibility: Visibility;
  presets: AccessPresetChoice[];
  editable: boolean;
  /** Whether the reader may hide it: its owner, or an administrator. */
  mayHide: boolean;
  busy?: boolean;
  /** Said between the switch and the presets. */
  note?: ReactNode;
};

/**
 * Who may see and change a node, as a draft: its visibility in a word, the Hidden switch and the
 * presets, then its owner — the configured one, when the draft gives it that — and everyone given
 * access.
 */
export function AccessWho({ info, draft, onDraft, onHide, visibility, presets, editable, mayHide, busy = false, note }: AccessWhoProps) {
  const access = useAccessIds();
  // Hidden as stored, or as the draft will make it.
  const hidden = draft.hide ?? isHiddenNode(info);
  const defaultOwner = draft.defaultOwner && info.default.uid !== info.owner.uid ? info.users.find((user) => user.uid === info.default.uid) : undefined;
  const owner = defaultOwner ?? info.owner;

  return (
    <>
      <AccessSection title='Who can see it' aside={<VisibilityBadge visibility={visibility} hidden={hidden} />}>
        <Text size='sm' c='dimmed'>
          {visibility ? VISIBILITY[visibility].explain : 'Everyone with an account can see it'}.
        </Text>
        {(mayHide || hidden) && (
          <Switch
            checked={hidden}
            disabled={!mayHide || busy}
            onChange={(event) => {
              const next = event.currentTarget.checked;
              onHide({ ...draft, hide: next === isHiddenNode(info) ? undefined : next });
            }}
            label='Hidden'
            description={`${hiddenExplain}${info.type === 'file' ? '' : ', with everything in it'}.`}
          />
        )}
        {note}
        {editable && (
          <Group gap='xs'>
            {presets.map((preset) => (
              <Tooltip key={preset.label} label={preset.explain} withArrow>
                <Button variant={preset.chosen ? 'light' : 'default'} size='compact-sm' onClick={preset.choose} disabled={busy}>
                  {preset.label}
                </Button>
              </Tooltip>
            ))}
          </Group>
        )}
      </AccessSection>

      <AccessSection title='People with access'>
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
    </>
  );
}
