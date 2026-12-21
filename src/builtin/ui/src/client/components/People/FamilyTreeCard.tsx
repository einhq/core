import { ActionIcon, Box, Group, Loader, Menu, Stack, Text, UnstyledButton } from '@mantine/core';
import { IconChevronDown, IconChevronUp, IconDots, IconHeartPlus, IconUser, IconUserMinus, IconUserPlus } from '@tabler/icons-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { MouseEvent } from 'react';
import { CARD_HEIGHT, CARD_WIDTH, type FamilyNode } from '../../lib/family-layout.ts';
import { openRoute } from '../../signals/module-ui.ts';
import { CoverAvatar } from '../Cover/CoverAvatar.tsx';

/** How far an expand bulge stands out from the card's edge, and how wide it is. */
const BULGE_HEIGHT = 15;
const BULGE_WIDTH = 34;

/** Which way a card's family is expanded: towards its parents or its children. */
export type FamilyDirection = 'up' | 'down';

/** A date's year as a card has room for it: `~1948` about then, `<1948` before, `>1948` after, else `1948`. */
const year = (date: string | undefined, qualifier: string | undefined): string | undefined => {
  const y = date?.slice(0, 4);
  if (!y) return undefined;
  if (qualifier === 'about') return `~${y}`;
  if (qualifier === 'before') return `<${y}`;
  if (qualifier === 'after') return `>${y}`;
  return y;
};

/** `1948 – 2011`, `b. 1948`, `d. 2011`, or nothing; an uncertain year as `year` shows it. */
export function lifeSpan(node: Pick<FamilyNode, 'born' | 'died' | 'bornQualifier' | 'diedQualifier'>): string | undefined {
  const born = year(node.born, node.bornQualifier);
  const died = year(node.died, node.diedQualifier);
  if (born && died) return `${born} – ${died}`;
  if (born) return `b. ${born}`;
  if (died) return `d. ${died}`;
  return undefined;
}

export type FamilyTreeCardProps = {
  node: FamilyNode;
  x: number;
  y: number;
  /** The person the tree is drawn for, highlighted so they can be found again. */
  isRoot: boolean;
  /** Parents exist that are not on screen. */
  moreParents: number;
  moreChildren: number;
  /** Waiting on this card's own expand, that way. */
  expanding: FamilyDirection | null;
  /** Relation controls are hidden for readers. */
  editable: boolean;
  onExpand: (direction: FamilyDirection) => void;
  /** The ways this card was expanded and can be folded back, each with a bulge that hides them again. */
  collapsible?: readonly FamilyDirection[];
  onCollapse?: (direction: FamilyDirection) => void;
  onAddRelation: (kind: 'parent' | 'partner' | 'child') => void;
  onRemoveRelation: () => void;
  /** Drawn inside the card instead of the portrait, the name and the relations menu. */
  content?: ReactNode;
  /** Given, a plain click on the name calls it instead of following the link; a new tab still follows it. */
  onOpen?: () => void;
};

/**
 * One person in the tree.
 *
 * A fixed box, because the layout measured it before it was drawn — a card that
 * sizes itself to its content would make every number in `family-layout.ts` a
 * guess. Names are clamped rather than allowed to grow for the same reason.
 *
 * The expand buttons sit on the edges they point at: parents above, children
 * below. A card with nothing more in a direction shows nothing there, so the
 * buttons are also the answer to "is this branch finished".
 */
export function FamilyTreeCard(
  { node, x, y, isRoot, moreParents, moreChildren, expanding, editable, onExpand, collapsible = [], onCollapse, onAddRelation, onRemoveRelation, content, onOpen }:
    FamilyTreeCardProps,
) {
  const span = lifeSpan(node);

  return (
    <Box
      className='mrx-family-card'
      data-person={node.path}
      style={{
        position: 'absolute',
        left: x,
        top: y,
        width: CARD_WIDTH,
        height: CARD_HEIGHT,
        borderRadius: 'var(--mantine-radius-md)',
        border: `1px solid ${isRoot ? 'var(--mantine-color-marine-5)' : 'var(--mantine-color-default-border)'}`,
        // A second pixel of ring rather than a thicker border, so the root's
        // portrait and text sit exactly where every other card's do.
        boxShadow: isRoot ? '0 0 0 1px var(--mantine-color-marine-5), var(--mantine-shadow-xs)' : 'var(--mantine-shadow-xs)',
        background: 'var(--mrx-surface-chrome)',
        boxSizing: 'border-box',
      }}
    >
      {moreParents > 0
        ? <ExpandBulge side='top' isRoot={isRoot} busy={expanding === 'up'} onClick={() => onExpand('up')} label={`Show ${node.name}'s parents`} />
        : onCollapse && collapsible.includes('up') && (
          <ExpandBulge
            side='top'
            folds
            isRoot={isRoot}
            busy={false}
            onClick={() => onCollapse('up')}
            label={`Hide ${node.name}'s parents`}
          />
        )}
      {moreChildren > 0
        ? <ExpandBulge side='bottom' isRoot={isRoot} busy={expanding === 'down'} onClick={() => onExpand('down')} label={`Show ${node.name}'s children`} />
        : onCollapse && collapsible.includes('down') && (
          <ExpandBulge
            side='bottom'
            folds
            isRoot={isRoot}
            busy={false}
            onClick={() => onCollapse('down')}
            label={`Hide ${node.name}'s children`}
          />
        )}

      {content ?? (
        <Group wrap='nowrap' gap='xs' pr={6} align='center' h='100%'>
          {
            /* The portrait is the card's full height, flush to its left edge — the
            face is what finds a person in a tree, and at this height a round
            avatar inside padding would be a thumbnail. Its own clip, because the
            card cannot clip: the expand bulges stand out of its edges. */
          }
          <Box
            style={{
              flex: 'none',
              alignSelf: 'stretch',
              overflow: 'hidden',
              borderRadius: 'calc(var(--mantine-radius-md) - 1px) 0 0 calc(var(--mantine-radius-md) - 1px)',
            }}
          >
            <CoverAvatar path={node.path} alt={node.name} size={CARD_HEIGHT - 2} radius={0} fallback={<IconUser size={24} />} />
          </Box>

          <Stack gap={0} style={{ flex: 1, minWidth: 0 }}>
            <Text
              component={Link}
              to={openRoute('person', node.path) ?? '#'}
              onClick={onOpen && ((event: MouseEvent) => {
                if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                event.preventDefault();
                onOpen();
              })}
              fz={13}
              lh={1.25}
              fw={isRoot ? 700 : 500}
              lineClamp={2}
              style={{ textDecoration: 'none', color: 'inherit' }}
            >
              {node.name}
            </Text>
            {span && <Text fz={11} c='dimmed' mt={2}>{span}</Text>}
          </Stack>

          {editable && (
            <Menu position='bottom-end' withinPortal>
              <Menu.Target>
                <ActionIcon size='sm' variant='subtle' color='gray' aria-label={`Edit ${node.name}'s relations`}>
                  <IconDots size={14} />
                </ActionIcon>
              </Menu.Target>
              <Menu.Dropdown>
                <Menu.Item leftSection={<IconUserPlus size={14} />} onClick={() => onAddRelation('parent')}>Add parent</Menu.Item>
                <Menu.Item leftSection={<IconHeartPlus size={14} />} onClick={() => onAddRelation('partner')}>Add partner</Menu.Item>
                <Menu.Item leftSection={<IconUserPlus size={14} />} onClick={() => onAddRelation('child')}>Add child</Menu.Item>
                <Menu.Divider />
                <Menu.Item leftSection={<IconUserMinus size={14} />} color='red' onClick={onRemoveRelation}>Remove a relation…</Menu.Item>
              </Menu.Dropdown>
            </Menu>
          )}
        </Group>
      )}
    </Box>
  );
}

type ExpandBulgeProps = {
  side: 'top' | 'bottom';
  /** Folds what an expand showed back away, its chevron pointing into the card rather than out of it. */
  folds?: boolean;
  isRoot: boolean;
  busy: boolean;
  onClick: () => void;
  label: string;
};

/**
 * An expand button shaped as a bulge of the card's own edge, so it stands out of
 * the card instead of lying over its name.
 *
 * It overlaps the card's border by the border's width and has no border of its
 * own on that side, so its background hides the card's edge where the two meet
 * and the outline runs on round it. The root card's outline is two pixels — its
 * border and the ring outside it — and so is the root's bulge.
 */
function ExpandBulge({ side, folds = false, isRoot, busy, onClick, label }: ExpandBulgeProps) {
  const edge = isRoot ? 2 : 1;
  const line = `${edge}px solid ${isRoot ? 'var(--mantine-color-marine-5)' : 'var(--mantine-color-default-border)'}`;
  const round = `${BULGE_WIDTH / 2}px`;
  return (
    <UnstyledButton
      className='mrx-family-bulge'
      onClick={onClick}
      disabled={busy}
      aria-label={label}
      style={{
        position: 'absolute',
        left: '50%',
        transform: 'translateX(-50%)',
        [side]: -(BULGE_HEIGHT + 1),
        width: BULGE_WIDTH,
        height: BULGE_HEIGHT + 1,
        zIndex: 1,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        boxSizing: 'border-box',
        background: 'var(--mrx-surface-chrome)',
        borderLeft: line,
        borderRight: line,
        ...(side === 'top'
          ? { borderTop: line, borderRadius: `${round} ${round} 0 0`, paddingTop: 1 }
          : { borderBottom: line, borderRadius: `0 0 ${round} ${round}`, paddingBottom: 1 }),
      }}
    >
      {busy ? <Loader size={10} /> : (side === 'top') !== folds ? <IconChevronUp size={14} /> : <IconChevronDown size={14} />}
    </UnstyledButton>
  );
}
