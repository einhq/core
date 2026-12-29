import { ActionIcon, Alert, Box, Button, Loader, type RenderTreeNodePayload, Stack, Text, TextInput, Tree, useTree } from '@mantine/core';
import { IconAlertTriangle, IconChevronRight, IconFolderFilled } from '@tabler/icons-react';
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { describeNodeError } from '../../lib/access.ts';
import { type Folder, type FolderListing, folderRows, foldersAbove } from '../../lib/folder-tree.ts';
import { joinPath, nameProblem } from '../../lib/node-path.ts';
import { Dialog, DialogActions, type DialogProps } from '../Surface/Dialog.tsx';
import { focusRow } from './focus-row.ts';

const INDENT = 20;
const ICON_SIZE = 18;

type ChooserProps = {
  /** The folders in a folder; `''` is asked for only when it is in `start`. */
  list: (path: string) => Promise<FolderListing>;
  /** Where the tree is open at first: the first of these that can be listed. */
  start: string[];
  /** Given, a folder is named to go in the chosen one; with the name left empty, the chosen one itself is meant. */
  newFolder?: { label: string; description: string; name: string };
  onChoose: (path: string) => void;
  onClose: () => void;
};

type FolderDialogProps = ChooserProps & Pick<DialogProps, 'opened' | 'title' | 'subtitle' | 'icon'>;

/** Choosing one folder from a tree of folders, EiN's own or another machine's. */
export function FolderDialog({ opened, title, subtitle, icon, ...chooser }: FolderDialogProps) {
  return (
    <Dialog opened={opened} onClose={chooser.onClose} title={title} subtitle={subtitle} icon={icon}>
      <FolderChooser {...chooser} />
    </Dialog>
  );
}

function FolderChooser({ list, start, newFolder, onChoose, onClose }: ChooserProps) {
  const [listings, setListings] = useState<ReadonlyMap<string, Folder[] | null>>(new Map());
  const [shown, setShown] = useState<string>();
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState(newFolder?.name ?? '');
  const area = useRef<HTMLDivElement>(null);
  // What the dialog opened with; a parent that draws again does not start it over.
  const opening = useRef({ list, start });

  const load = useCallback(async (path: string) => {
    const { folders } = await opening.current.list(path);
    setListings((current) => new Map(current).set(path, folders));
  }, []);
  const tree = useTree({ onLoadChildren: load });
  // Its setters are new each render; what opens the tree runs once.
  const setters = useRef(tree);
  setters.current = tree;

  useEffect(() => {
    let current = true;
    const open = async () => {
      let failure: unknown;
      for (const candidate of opening.current.start) {
        try {
          const { path, folders } = await opening.current.list(candidate);
          const above = foldersAbove(path);
          const listed = await Promise.all(above.map((each) => opening.current.list(each).then((found) => found.folders, () => null)));
          if (!current) return;
          setListings(new Map([...above.map((each, index) => [each, listed[index]] as const), [path, folders]]));
          setters.current.setExpandedState(Object.fromEntries([...above, path].map((each) => [each, true])));
          setters.current.setSelectedState([path]);
          setShown(path);
          return;
        } catch (err) {
          failure = err;
        }
      }
      if (current) setError(describeNodeError(failure));
    };
    void open();
    return () => {
      current = false;
    };
  }, []);

  useEffect(() => {
    if (shown) focusRow(area.current?.querySelector<HTMLElement>('[role=treeitem][aria-selected=true]'));
  }, [shown]);

  const data = useMemo(() => shown === undefined ? [] : folderRows(listings, shown), [listings, shown]);
  const selected = tree.selectedState[0];
  const typed = name.trim();
  const problem = newFolder && typed ? nameProblem(typed) : null;
  const chosen = selected === undefined || problem ? undefined : newFolder && typed ? joinPath(selected, typed) : selected;
  const choose = () => chosen !== undefined && onChoose(chosen);

  // The arrow keys move the focus (Mantine's tree); the selection goes with it.
  const follow = (event: KeyboardEvent) => {
    if (!event.key.startsWith('Arrow')) return;
    const row = (event.target as HTMLElement).closest<HTMLElement>('[role=treeitem]');
    if (row?.dataset.value) tree.setSelectedState([row.dataset.value]);
  };

  return (
    <>
      <Stack gap='md'>
        <Box
          ref={area}
          data-nodes-area
          onKeyUp={follow}
          onKeyDown={(event) => event.key === 'Enter' && choose()}
          style={{
            height: 'min(360px, 45dvh)',
            overflow: 'auto',
            border: '1px solid var(--mantine-color-default-border)',
            borderRadius: 'var(--mantine-radius-sm)',
          }}
        >
          {error ? <Alert color='red' variant='light' icon={<IconAlertTriangle size={16} />} m='xs'>{error}</Alert> : shown === undefined ? <Loader size='sm' m='md' /> : (
            <Tree
              className='mrx-node-tree'
              aria-label='Folders'
              data={data}
              tree={tree}
              levelOffset={0}
              expandOnClick={false}
              selectOnClick={false}
              renderNode={(payload) => <FolderRow {...payload} onSelect={(path) => tree.setSelectedState([path])} />}
            />
          )}
        </Box>
        {newFolder && (
          <TextInput
            label={newFolder.label}
            description={newFolder.description}
            value={name}
            error={problem}
            autoComplete='off'
            onChange={(event) => setName(event.currentTarget.value)}
            onKeyDown={(event) => event.key === 'Enter' && choose()}
          />
        )}
      </Stack>
      <DialogActions hint={chosen && <Text size='sm' ff='monospace' style={{ overflowWrap: 'anywhere' }}>{chosen}</Text>}>
        <Button variant='default' onClick={onClose}>Cancel</Button>
        <Button disabled={chosen === undefined} onClick={choose}>Choose</Button>
      </DialogActions>
    </>
  );
}

/** A folder, drawn as a row of the nodes explorer is. */
function FolderRow({ node, level, expanded, hasChildren, isLoading, loadError, tree, elementProps, onSelect }: RenderTreeNodePayload & { onSelect: (path: string) => void }) {
  return (
    <div
      className={elementProps.className}
      data-selected={elementProps['data-selected']}
      data-value={elementProps['data-value']}
      title={node.value}
      style={{ ...elementProps.style, display: 'flex', alignItems: 'center', gap: 6, padding: '2px 6px', paddingLeft: 6 + (level - 1) * INDENT }}
      onClick={(event) => {
        onSelect(node.value);
        focusRow(event.currentTarget.closest<HTMLElement>('[role=treeitem]'));
      }}
      onDoubleClick={() => hasChildren && tree.toggleExpanded(node.value)}
    >
      {hasChildren
        ? (
          <ActionIcon
            variant='subtle'
            color='gray'
            size={ICON_SIZE}
            tabIndex={-1}
            aria-label={expanded ? 'Collapse' : 'Expand'}
            onClick={(event) => {
              event.stopPropagation();
              tree.toggleExpanded(node.value);
            }}
            onDoubleClick={(event) => event.stopPropagation()}
          >
            {isLoading ? <Loader size={10} /> : (
              <IconChevronRight
                size={14}
                style={{ transform: expanded ? 'rotate(90deg)' : undefined, transition: 'transform var(--mrx-dur-fast) var(--mrx-ease)' }}
              />
            )}
          </ActionIcon>
        )
        : <span style={{ width: ICON_SIZE, flexShrink: 0 }} />}
      <IconFolderFilled size={ICON_SIZE} aria-hidden style={{ flexShrink: 0, color: 'var(--mantine-color-yellow-filled)' }} />
      <Text size='sm' ff='monospace' truncate style={{ minWidth: 0 }}>{node.label}</Text>
      {loadError && <Text size='xs' c='red' truncate title={loadError.message}>{describeNodeError(loadError)}</Text>}
    </div>
  );
}
