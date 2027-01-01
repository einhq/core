import { Alert, Badge, Group, Stack, Text } from '@mantine/core';
import { IconAlertCircle, IconCheck } from '@tabler/icons-react';
import { useAccessIds } from '../../hooks/useAccessIds.ts';
import type { NodeAccess } from '../../hooks/useNodeAccess.ts';
import { allDraft, buildShareCommand, closedFolderNote, defaultDraft, openingDraft, privateDraft, type ShareDraft } from '../../lib/share.ts';
import { shareLinkOf } from '../../signals/module-ui.ts';
import { nounOf } from '../../signals/node-types.ts';
import { PageLoader } from '../Layout/PageLoader.tsx';
import { ACCESS_ALL_EXPLAIN, AccessSection, AccessWho, defaultExplain } from './AccessWho.tsx';
import { ExceptionsSection } from './ExceptionsSection.tsx';
import { LinkSection } from './LinkSection.tsx';

/**
 * Who has access to a node (`useNodeAccess`), for the access dialog and the Access tab of a node's
 * edit dialog, whose Save writes it. Presets set the rows to the configured default access, to
 * everyone with an account, to the owner alone, or to what holds the node.
 */
export function NodeAccessFields({ access }: { access: NodeAccess }) {
  const you = useAccessIds();
  const { path, info, draft, holder, follow, editable, busy, report, error } = access;

  if (access.loading && !info) return <PageLoader />;
  if (error) return <Alert color='red' icon={<IconAlertCircle size={16} />}>{error.message}</Alert>;
  if (!info || !draft) return null;

  // Whether a link may open it, and how, is the module's whose node it is to say, or the page's that opened the dialog.
  const linkKind = access.link ? { shows: 'node' as const, ...(access.link.noun ? { noun: access.link.noun } : {}) } : shareLinkOf(info.type, info.path);
  const noun = linkKind?.noun ?? nounOf(info.type);
  const ownerName = info.owner.title ?? info.owner.username ?? `user ${info.owner.uid}`;
  // The Hidden switch is the owner's or an administrator's.
  const mayHide = editable && (info.owner.uid === you?.uid || you?.admin === true);
  const closedFolder = closedFolderNote(info, info.guestBrowsing);
  const holderNoun = holder && nounOf(holder.type);
  const preset = (label: string, explain: string, to: ShareDraft) => ({
    label,
    explain,
    chosen: !follow && buildShareCommand(path, to) === buildShareCommand(path, draft),
    choose: () => access.setDraft(to),
  });
  // From the node as it is stored, not from a draft that gives it to another owner.
  const stored = { ...openingDraft(info), hide: draft.hide };
  const presets = [
    preset('Default', defaultExplain(info), defaultDraft(info)),
    preset('All', ACCESS_ALL_EXPLAIN, allDraft(stored, info.groups)),
    preset('Private', 'Only the owner can see it', privateDraft(stored)),
    ...(holder ? [{ label: `Same access as the ${holderNoun}`, explain: `As “${holder.title}” is, and changed with it`, chosen: follow, choose: access.followHolder }] : []),
  ];

  return (
    <Stack gap={36}>
      {!editable && (
        <Text size='sm' c='dimmed'>
          {you?.showAs !== undefined
            ? 'This sign-in shows things as a group, so it changes nothing. Stop with Showing as … at the top to change who it is shared with.'
            : `Only ${ownerName} and people who can edit it can change who it is shared with.`}
        </Text>
      )}

      <AccessWho
        info={info}
        draft={draft}
        onDraft={access.setDraft}
        onHide={access.setHide}
        presets={presets}
        editable={editable}
        mayHide={mayHide}
        busy={busy}
        note={
          <>
            {closedFolder && <Text size='sm' c='dimmed'>{closedFolder}</Text>}
            {info.pinned && holder && !follow && <Text size='sm' c='dimmed'>It has its own access: changes to that of the {holderNoun} “{holder.title}” do not reach it.
            </Text>}
          </>
        }
      />

      {(linkKind !== undefined || info.links.length > 0) && (
        <AccessSection title={linkKind?.shows === 'account' ? 'Show it on a screen' : 'Share with a link'}>
          <LinkSection
            links={info.links}
            editable={editable}
            noun={noun}
            exceptions={info.exceptionCount}
            shows={linkKind?.shows ?? 'node'}
            accounts={info.displayAccounts}
            onCreate={access.createLink}
            onExpiry={access.setLinkExpiry}
            onRemove={access.removeLink}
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
            onFollow={access.shareLikeThis}
            onFollowAll={access.shareAllLikeThis}
          />
        </AccessSection>
      )}

      {report && (
        <Alert color={report.warn ? 'yellow' : 'green'} icon={report.warn ? <IconAlertCircle size={16} /> : <IconCheck size={16} />}>
          {report.text}
        </Alert>
      )}
    </Stack>
  );
}
