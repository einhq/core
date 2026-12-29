import { Alert, Select, Stack, Switch, Text } from '@mantine/core';
import { IconAlertCircle } from '@tabler/icons-react';
import { useAccessIds } from '../../hooks/useAccessIds.ts';
import type { NewAccess } from '../../hooks/useNewAccess.ts';
import { allDraft, buildShareCommand, defaultDraft, openingDraft, privateDraft, type ShareDraft } from '../../lib/share.ts';
import { LINK_EXPIRIES } from '../../lib/share-link.ts';
import { shareLinkOfNew } from '../../signals/module-ui.ts';
import { nounOf } from '../../signals/node-types.ts';
import { PageLoader } from '../Layout/PageLoader.tsx';
import { ACCESS_ALL_EXPLAIN, AccessSection, AccessWho, defaultExplain } from './AccessWho.tsx';

/** How long a link works unless another time is chosen. */
const DEFAULT_DAYS = 30;

/** The value a Select has for a link without an end. */
const NEVER = 'never';

/**
 * The access dialog's choices for something that is not made yet (`useNewAccess`), for a form that
 * makes it: who sees and changes it, starting from what it gets by itself, and a link to
 * make with it. Nothing is written here; the form gives the node its access once it is there.
 */
export function NewAccessFields({ access }: { access: NewAccess }) {
  const you = useAccessIds()?.uid;
  const { info, opening, inherits, draft, setDraft, link, setLink, error } = access;
  if (error) return <Alert color='red' icon={<IconAlertCircle size={16} />}>{error.message}</Alert>;
  if (!info || !opening || !draft) return <PageLoader />;

  // Whether a link may open it, and what it is called, is said of its type or of the folder it is made in.
  const linkKind = shareLinkOfNew(info.type, info.path);
  const noun = linkKind?.noun ?? nounOf(info.type);
  const same = (preset: ShareDraft) => buildShareCommand('', { ...preset, hide: draft.hide }) === buildShareCommand('', draft);
  const presets = [
    ...(inherits ? [{ label: 'Usual', explain: `As a new ${noun} is, left as it is`, draft: opening }] : []),
    { label: 'Default', explain: defaultExplain(info, 'your new things are'), draft: defaultDraft(info) },
    // All and Private start from the node as it is made, not from a draft that gives it to another owner.
    { label: 'All', explain: ACCESS_ALL_EXPLAIN, draft: allDraft(openingDraft(info), info.groups) },
    { label: 'Private', explain: info.owner.uid === you ? 'Only you can see it' : 'Only the owner can see it', draft: privateDraft(openingDraft(info)) },
  ].map((preset) => ({ ...preset, chosen: same(preset.draft), choose: () => setDraft({ ...preset.draft, hide: draft.hide }) }));

  return (
    <Stack gap={36}>
      <AccessWho
        info={info}
        draft={draft}
        onDraft={setDraft}
        onHide={setDraft}
        presets={presets}
        editable={info.canEdit}
        mayHide={info.canEdit}
      />
      {info.canEdit && linkKind?.shows === 'node' && (
        <AccessSection title='Share with a link'>
          <Switch
            checked={link !== null}
            onChange={(event) => setLink(event.currentTarget.checked ? { days: DEFAULT_DAYS } : null)}
            label='Make a link for someone without an account'
            description={`Anyone with the link can view the ${noun}. You get it to copy once the ${noun} is made.`}
          />
          {link && (
            <Select
              label='Works for'
              data={LINK_EXPIRIES.map(({ label, days }) => ({ value: days === null ? NEVER : String(days), label }))}
              value={link.days === null ? NEVER : String(link.days)}
              onChange={(value) => setLink({ days: value === null || value === NEVER ? null : Number(value) })}
              allowDeselect={false}
              w={180}
            />
          )}
        </AccessSection>
      )}
      {!info.canEdit && <Text size='sm' c='dimmed'>You cannot make one here.</Text>}
    </Stack>
  );
}
