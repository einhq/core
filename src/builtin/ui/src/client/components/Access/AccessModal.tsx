import { Button } from '@mantine/core';
import { useEffect, useState } from 'react';
import { useNodeAccess } from '../../hooks/useNodeAccess.ts';
import { patternOf } from '../../signals/node-types.ts';
import type { ShareLinkOptions } from '../../signals/share.ts';
import { isHatPattern } from '../EntityDetail/HatField.tsx';
import { Dialog, DialogActions } from '../Surface/Dialog.tsx';
import { NodeAccessFields } from './NodeAccessFields.tsx';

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
 * What is in it is `NodeAccessFields`, over `useNodeAccess`.
 */
export function AccessPanel({ path, link, enabled, onClose, onInfo }: AccessPanelProps) {
  const access = useNodeAccess(path, { enabled, link });
  const { info, editable, changed, busy, saving, save } = access;

  useEffect(() => {
    if (info) onInfo?.({ title: info.title, type: info.type });
  }, [info?.title, info?.type]);

  return (
    <>
      <NodeAccessFields access={access} />
      {info && (
        <DialogActions>
          {onClose && <Button variant='default' onClick={onClose}>{editable && changed ? 'Cancel' : 'Close'}</Button>}
          {editable && (
            <Button
              loading={saving}
              disabled={!changed || (busy && !saving)}
              onClick={() => void save().then(({ gone }) => gone && onClose?.(), () => {})}
            >
              Save
            </Button>
          )}
        </DialogActions>
      )}
    </>
  );
}
