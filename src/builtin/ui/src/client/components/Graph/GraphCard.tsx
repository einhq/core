import { Box, Stack, Text } from '@mantine/core';
import type { ComponentPropsWithoutRef, CSSProperties, ReactNode } from 'react';
import { GRAPH_CARD_BAND, GRAPH_CARD_TALL_BAND, type GraphBox } from '../../lib/graph.ts';
import { TablerIcon } from '../Icon/mod.ts';

type GraphCardProps = Omit<ComponentPropsWithoutRef<'div'>, 'title' | 'color'> & {
  id: string;
  /** Where it stands in the drawing (`GraphView.toLocal`), and its size. */
  box: GraphBox;
  /** The theme colour of its kind, behind its title. */
  color?: string;
  icon?: string;
  /** Left out, the card is its frame alone, without a band or padding, for `children` to fill: a picture, a note. */
  title?: string;
  /** A long title goes on to a second line, breaking after a dot, instead of being cut short. */
  tall?: boolean;
  /** At the end of its title's line. */
  aside?: ReactNode;
  /** What stands below its title. */
  lines?: ReactNode;
  chosen?: boolean;
  /** Something is wrong with it: outlined in red. */
  wrong?: boolean;
  style?: CSSProperties;
  /** Laid over the card, such as the ports its wires meet it at; all there is on one without a title. */
  children?: ReactNode;
};

/** `text` with a place to break after each dot, which a browser does not break a word at. */
const breakable = (text: string) => text.split(/(?<=\.)/).flatMap((part, at) => at ? [<wbr key={at} />, part] : [part]);

/** One card of a graph: a band in its kind's colour with an icon and its title, and lines below; of any size. `data-node-id` on it is its id. */
export function GraphCard({ id, box, color = 'gray', icon, title, tall, aside, lines, chosen, wrong, style, children, ...rest }: GraphCardProps) {
  const band = tall ? GRAPH_CARD_TALL_BAND : GRAPH_CARD_BAND;
  return (
    <Box
      data-node-id={id}
      {...rest}
      style={{
        position: 'absolute',
        left: box.x,
        top: box.y,
        width: box.width,
        height: box.height,
        borderRadius: 'var(--mantine-radius-md)',
        border: `${chosen ? 2 : 1}px solid ${wrong ? 'var(--mantine-color-red-6)' : chosen ? 'var(--mantine-primary-color-filled)' : 'var(--mantine-color-default-border)'}`,
        background: title === undefined
          ? 'var(--mrx-surface-raised)'
          : `linear-gradient(var(--mantine-color-${color}-light) 0 ${band}px, transparent ${band}px), var(--mrx-surface-raised)`,
        boxShadow: 'var(--mantine-shadow-xs)',
        padding: title === undefined ? 0 : '0 14px',
        ...style,
      }}
    >
      {title !== undefined && (
        <Stack gap={2} style={{ minWidth: 0 }}>
          <Box style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, height: band }}>
            {icon && <TablerIcon name={icon} size={16} color={`var(--mantine-color-${color}-light-color)`} style={{ flexShrink: 0 }} />}
            {tall
              ? <Text size='sm' fw={600} lineClamp={2} lh={1.25} title={title} style={{ flex: aside ? 1 : undefined, overflowWrap: 'anywhere' }}>{breakable(title)}</Text>
              : <Text size='sm' fw={600} truncate style={aside ? { flex: 1 } : undefined}>{title}</Text>}
            {aside}
          </Box>
          {lines}
        </Stack>
      )}
      {children}
    </Box>
  );
}
