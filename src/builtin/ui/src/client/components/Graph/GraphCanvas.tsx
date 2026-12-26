import { ActionIcon, Box, Stack, Tooltip } from '@mantine/core';
import type { ReactNode } from 'react';
import type { GraphView } from '../../hooks/useGraphView.ts';
import { HatGround } from '../EntityDetail/HatGround.tsx';
import { TablerIcon } from '../Icon/mod.ts';

type GraphCanvasProps = {
  /** What `useGraphView` answered for the cards. */
  view: GraphView;
  /** Picks where the tiling behind the drawing is cut, so each graph keeps its own. */
  seed: string;
  /** The wires, drawn below the cards: SVG elements, in the drawing's terms (`view.toLocal`). */
  wires: ReactNode;
  /** The cards, and what lies above them. */
  children: ReactNode;
  /** What the button that fits the graph says. */
  fitLabel: string;
  /** Buttons of the page's, above the canvas's own in its corner. */
  tools?: ReactNode;
};

/** A graph of cards joined by wires, in a box it is dragged and zoomed in. It fills its parent. */
export function GraphCanvas({ view, seed, wires, children, fitLabel, tools }: GraphCanvasProps) {
  const { panZoom, content, insets, inPage } = view;
  const at = panZoom.view;
  return (
    <Box style={{ position: 'relative', height: '100%', minHeight: 0 }}>
      <Box
        ref={panZoom.ref}
        style={{
          position: 'absolute',
          inset: 0,
          // Not `hidden`: that can still be scrolled, which focusing a card out of view would do.
          overflow: 'clip',
          touchAction: inPage ? 'pan-y' : 'none',
          userSelect: 'none',
          cursor: panZoom.dragging ? 'grabbing' : 'grab',
          background: 'var(--mrx-surface-base)',
        }}
      >
        <HatGround width={panZoom.size.width} height={panZoom.size.height} seed={seed} />
        <Box
          style={{
            position: 'absolute',
            left: 0,
            top: 0,
            width: content.width,
            height: content.height,
            transformOrigin: '0 0',
            transform: at ? `translate(${at.x}px, ${at.y}px) scale(${at.scale})` : undefined,
            visibility: at ? undefined : 'hidden',
          }}
        >
          <svg width={content.width} height={content.height} style={{ position: 'absolute', inset: 0, overflow: 'visible' }} aria-hidden='true'>
            {wires}
          </svg>
          {children}
        </Box>
      </Box>
      <Stack gap={8} style={{ position: 'absolute', top: 8, right: 8 + insets.right, zIndex: 1 }}>
        {tools}
        <Tooltip label={fitLabel} position='left'>
          <ActionIcon variant='filled' color='dark' size={36} onClick={view.fit} aria-label={fitLabel}>
            <TablerIcon name='zoom-scan' size={18} />
          </ActionIcon>
        </Tooltip>
      </Stack>
    </Box>
  );
}
