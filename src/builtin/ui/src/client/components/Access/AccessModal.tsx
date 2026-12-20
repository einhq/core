import { Alert, Badge, Button, Group, Stack, Switch, Text, Tooltip } from '@mantine/core';
import { IconAlertCircle, IconCheck } from '@tabler/icons-react';
import { type ReactNode, useEffect, useState } from 'react';
import type { AccessInfo, AccessSetResult } from '@ein/api';
import { useAccessIds } from '../../hooks/useAccessIds.ts';
import { type LinkExpiry, useShare, useShareHolder } from '../../hooks/useShare.ts';
import { countOf } from '../../lib/count-of.ts';
import { buildShareCommand, defaultDraft, draftVisibility, isHiddenNode, isPrivateMedia, openingDraft, privateDraft, type ShareDraft } from '../../lib/share.ts';
import { nounOf, patternOf, shareLinkOf } from '../../signals/module-ui.ts';
import { closeLightboxWithoutReturn, currentMediaItem } from '../../signals/album.ts';
import { notify } from '../../signals/notify.ts';
import { noteSharingChanged, type ShareLinkOptions } from '../../signals/share.ts';
import { hiddenShown } from '../../signals/user.ts';
import { isHatPattern } from '../EntityDetail/HatField.tsx';
import { PageLoader } from '../Layout/PageLoader.tsx';
import { Dialog, DialogActions } from '../Surface/Dialog.tsx';
import { ExceptionsSection } from './ExceptionsSection.tsx';
import { LinkSection } from './LinkSection.tsx';
import { PeopleEditor } from './PeopleEditor.tsx';
import { hiddenExplain, VISIBILITY, VisibilityBadge } from './AccessChip.tsx';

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

/** What the Default preset does to the node: whom the configured default shares it with, and who then owns it. */
const defaultExplain = (info: AccessInfo): string => {
  const { uid, gid, ownerName, groupName } = info.default;
  const group = info.groups.find((each) => each.gid === gid);
  const shared = `Shared as new things are, with ${group?.title ?? group?.groupname ?? groupName ?? `group ${gid}`}`;
  if (uid === info.owner.uid) return shared;
  const owner = info.users.find((user) => user.uid === uid);
  return `${shared}, and owned by ${owner?.title ?? owner?.username ?? ownerName ?? `user ${uid}`}`;
};

/** What a save did, in a sentence or two; failures make it a warning. */
const saveReport = (result: AccessSetResult): { text: string; warn: boolean } => {
  const parts = ['Saved.'];
  if (result.pinned > 0) {
    parts.push(result.pinned === 1 ? '1 item inside has its own access.' : `${countOf(result.pinned, 'item', 'items')} inside have their own access.`);
  }
  if (result.failed > 0) parts.push(`${countOf(result.failed, 'item', 'items')} inside were left as they were: you cannot change them.`);
  return { text: parts.join(' '), warn: result.failed > 0 };
};

type AccessModalProps = {
  /** The node being shared. */
  path: string;
  /** How a link made here opens it, when its page says (a game's: at its page, with its servers). */
  link?: ShareLinkOptions;
  opened: boolean;
  onClose: () => void;
};

/**
 * Who may see a node, and who may change it: an album, a person, a device, a track or a location,
 * because the question is the same for all of them and the answer is stored the same way — mode
 * bits plus an access list on the node, which a save gives everything below it.
 */
export function AccessModal({ path, link, opened, onClose }: AccessModalProps) {
  const [shown, setShown] = useState<{ title: string; type: string } | null>(null);
  const pattern = shown ? patternOf(shown.type) : undefined;
  return (
    <Dialog
      opened={opened}
      onClose={onClose}
      title={shown ? `Access to “${shown.title}”` : 'Access'}
      icon='lock-access'
      pattern={isHatPattern(pattern) ? pattern : 'mixed'}
      size='lg'
    >
      <AccessPanel path={path} link={link} enabled={opened} onClose={onClose} onInfo={setShown} />
    </Dialog>
  );
}

type AccessPanelProps = {
  path: string;
  /** How a link made here opens the node, in place of what its module says of its type or folder. */
  link?: ShareLinkOptions;
  /** Fetch and show; `false` while the panel is parked somewhere hidden. */
  enabled: boolean;
  /** Given, a Cancel/Close button is shown that calls it; absent, the host owns closing. */
  onClose?: () => void;
  /** Told what the node is called and what type it is, for a host that names it in its title. */
  onInfo?: (info: { title: string; type: string }) => void;
};

/**
 * The access dialog's body, so another dialog — the node properties — can carry it as a tab, and
 * the nodes explorer's tool pane can show it; its buttons are the dialog's bar, or a row there.
 *
 * People are changed in a draft and saved together, in one walk over everything below the node; a link is made,
 * changed and deleted at once, since one copied before a save would open nothing. Its visibility —
 * public, restricted, private — is what the rows and links add up to, shown as they change; two
 * presets set the rows to the configured default access, or to the owner alone.
 */
export function AccessPanel({ path, link, enabled, onClose, onInfo }: AccessPanelProps) {
  const share = useShare(path, enabled);
  const { info, revision, loading, error } = share;
  const access = useAccessIds();

  const [draft, setDraft] = useState<ShareDraft | null>(null);
  // Any write, which holds the controls still; `saving` is the Save button's own, which a link
  // made or deleted does not set.
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [report, setReport] = useState<{ text: string; warn: boolean } | null>(null);
  // A node that has its own access can be given back to what holds it: then the draft shows the
  // holder's access, and a save takes it from there and lets the holder's changes reach it again.
  const holder = useShareHolder(path, enabled && info?.pinned === true);
  const [follow, setFollow] = useState(false);

  // A fresh read replaces the draft: the dialog opens on what is actually stored, and a save
  // re-reads so the rows show what the server settled on. Reading only the links again does not.
  useEffect(() => {
    if (info) setDraft(openingDraft(info));
    setFollow(false);
  }, [revision]);

  useEffect(() => {
    if (info) onInfo?.({ title: info.title, type: info.type });
  }, [info?.title, info?.type]);

  useEffect(() => {
    if (!enabled) setReport(null);
  }, [enabled]);

  if (loading && !info) return <PageLoader />;

  if (error) {
    return (
      <Alert color='red' icon={<IconAlertCircle size={16} />}>
        {error.message}
      </Alert>
    );
  }

  if (!info || !draft) return null;

  const editable = info.canEdit;
  // Whether a link may open it, and how, is the module's whose node it is to say, or the page's that opened the dialog.
  const linkKind = link ? { shows: 'node' as const, ...(link.noun ? { noun: link.noun } : {}) } : shareLinkOf(info.type, info.path);
  const noun = linkKind?.noun ?? nounOf(info.type);
  const ownerName = info.owner.title ?? info.owner.username ?? `user ${info.owner.uid}`;
  // The owner a save leaves it with: the configured one, when the draft gives it that.
  const defaultOwner = draft.defaultOwner && info.default.uid !== info.owner.uid ? info.users.find((user) => user.uid === info.default.uid) : undefined;
  const changed = follow || buildShareCommand(path, draft) !== buildShareCommand(path, openingDraft(info));
  const visibility = draftVisibility(draft, info.links.length > 0, info.guestBrowsing);
  // Hidden as stored, or as the draft will make it; the switch is the owner's or an administrator's.
  const hidden = draft.hide ?? isHiddenNode(info);
  const mayHide = editable && (info.owner.uid === access?.uid || access?.admin === true);
  const own = isPrivateMedia({ mode: info.mode, uid: info.owner.uid, acl: [] }, access?.uid) &&
    info.grants.every((grant) => grant.source === 'primary' || grant.level === 'none');
  // A folder or album made private keeps its owner alone out front, and what it holds its own access: a save changes it alone.
  const noRecursive = own && info.pinned && info.type !== 'file';
  const holderNoun = holder && nounOf(holder.type);
  const presets = [
    { label: 'Default', explain: defaultExplain(info), draft: defaultDraft(info) },
    { label: 'Private', explain: 'Only the owner can see it', draft: privateDraft(draft) },
    ...(holder ? [{ label: `Same access as the ${holderNoun}`, explain: `As “${holder.title}” is, and changed with it`, draft: openingDraft(holder), follow: true }] : []),
  ];
  const chosen = (preset: { draft: ShareDraft; follow?: boolean }) =>
    preset.follow ? follow : !follow && buildShareCommand(path, preset.draft) === buildShareCommand(path, draft);
  const edit = (next: ShareDraft) => {
    setDraft(next);
    setFollow(false);
  };

  /** Run a write, report what it did or why it failed. */
  const write = async (action: () => Promise<{ text: string; warn: boolean } | null>) => {
    setBusy(true);
    setReport(null);
    try {
      setReport(await action());
    } catch (err) {
      setReport({ text: err instanceof Error ? err.message : String(err), warn: true });
    } finally {
      setBusy(false);
      // Even a failed write may have changed part of it.
      noteSharingChanged(path);
    }
  };

  const save = async () => {
    setSaving(true);
    // Hidden while this sign-in does not show hidden things, it is gone from here once saved: the
    // dialog, and a viewer on it, close rather than read it again.
    const goes = draft.hide === true && !hiddenShown.peek();
    try {
      await write(async () => saveReport(follow && holder ? await share.shareLike(holder.path) : await share.save(draft, { noRecursive })));
      if (goes) {
        const viewed = currentMediaItem.peek()?.path;
        if (viewed && (viewed === path || viewed.startsWith(`${path}/`))) closeLightboxWithoutReturn();
        notify({ message: 'Hidden: it shows again once you show hidden things.' });
        onClose?.();
      }
    } finally {
      setSaving(false);
    }
  };

  const createLink = (expiry?: LinkExpiry, as?: string) =>
    write(async () => {
      const created = await share.createLink(expiry, as, link);
      return created.failed > 0 ? { text: `The link does not open ${countOf(created.failed, 'item', 'items')} inside that you may not change.`, warn: true } : null;
    });

  return (
    <>
      <Stack gap='lg'>
        {!editable && (
          <Text size='sm' c='dimmed'>
            {access?.showAs !== undefined
              ? 'This sign-in shows things as a group, so it changes nothing. Stop with Showing as … at the top to change who it is shared with.'
              : `Only ${ownerName} and people who can edit it can change who it is shared with.`}
          </Text>
        )}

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
                setDraft({ ...draft, hide: next === isHiddenNode(info) ? undefined : next });
              }}
              label='Hidden'
              description={`${hiddenExplain}${info.type === 'file' ? '' : ', with everything in it'}.`}
            />
          )}
          {info.pinned && holder && !follow && <Text size='sm' c='dimmed'>It has its own access: changes to that of the {holderNoun} “{holder.title}” do not reach it.</Text>}
          {editable && (
            <Group gap='xs'>
              {presets.map((preset) => (
                <Tooltip key={preset.label} label={preset.explain} withArrow>
                  <Button
                    variant={chosen(preset) ? 'light' : 'default'}
                    size='compact-sm'
                    onClick={() => {
                      setDraft(preset.draft);
                      setFollow(preset.follow === true);
                    }}
                    disabled={busy}
                  >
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
            onChange={edit}
            info={info}
            owner={defaultOwner
              ? {
                uid: defaultOwner.uid,
                name: defaultOwner.title ?? defaultOwner.username,
                username: defaultOwner.username,
                path: defaultOwner.path,
                personPath: defaultOwner.personPath,
                you: access?.uid === defaultOwner.uid,
              }
              : {
                uid: info.owner.uid,
                name: ownerName,
                username: info.owner.username,
                path: info.owner.path,
                personPath: info.owner.personPath,
                you: access?.uid === info.owner.uid,
              }}
            editable={editable}
            showMembers={access?.admin === true}
          />
        </AccessSection>

        {(linkKind !== undefined || info.links.length > 0) && (
          <AccessSection title={linkKind?.shows === 'account' ? 'Show it on a screen' : 'Share with a link'}>
            <LinkSection
              links={info.links}
              editable={editable}
              noun={noun}
              exceptions={info.exceptionCount}
              shows={linkKind?.shows ?? 'node'}
              accounts={info.displayAccounts}
              onCreate={createLink}
              onExpiry={(id, expiry) => write(async () => (await share.setLinkExpiry(id, expiry), null))}
              onRemove={(id) => write(async () => (await share.removeLink(id), null))}
            />
          </AccessSection>
        )}

        {info.exceptionCount > 0 && (
          <AccessSection
            title={
              <Group gap={6} wrap='nowrap'>
                <span>With their own access</span>
                <Badge size='sm' variant='light' color='gray'>{info.exceptionCount}</Badge>
              </Group>
            }
          >
            <ExceptionsSection
              exceptions={info.exceptions}
              count={info.exceptionCount}
              noun={noun}
              editable={editable}
              onFollow={(paths) => write(async () => (await share.shareLikeThis(paths), null))}
              onFollowAll={() => write(async () => (await share.shareAllLikeThis(), null))}
            />
          </AccessSection>
        )}

        {report && (
          <Alert color={report.warn ? 'yellow' : 'green'} icon={report.warn ? <IconAlertCircle size={16} /> : <IconCheck size={16} />}>
            {report.text}
          </Alert>
        )}
      </Stack>

      <DialogActions>
        {onClose && <Button variant='default' onClick={onClose}>{editable && changed ? 'Cancel' : 'Close'}</Button>}
        {editable && <Button loading={saving} disabled={!changed || (busy && !saving)} onClick={save}>Save</Button>}
      </DialogActions>
    </>
  );
}
