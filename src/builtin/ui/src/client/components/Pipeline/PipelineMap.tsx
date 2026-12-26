import { ActionIcon, Box, Group, Text, Tooltip, UnstyledButton } from '@mantine/core';
import { IconArrowRight } from '@tabler/icons-react';
import { type MouseEvent, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import type { PipelineRow, PipelineSummary } from '@ein/api';
import { useGraphView } from '../../hooks/useGraphView.ts';
import { type GraphBox, wirePath } from '../../lib/graph.ts';
import { chainOf, type MapNode, pipelineGraph } from '../../lib/pipeline-map.ts';
import { GraphCanvas } from '../Graph/GraphCanvas.tsx';
import { GraphCard } from '../Graph/GraphCard.tsx';
import { GraphWire } from '../Graph/GraphWire.tsx';
import { WORKLOAD_COLORS, WORKLOAD_LABELS, type WorkloadState } from './palette.ts';
import { TriggerPopover } from './TriggerPopover.tsx';

type Props = {
  definitions: PipelineSummary[];
  /** How many instances each pipeline has in each state. */
  rows: PipelineRow[];
};

const WIDTH = 190;
const HEIGHT: Record<MapNode['kind'], number> = { fact: 46, event: 46, pipeline: 76 };
const PLACES = { column: 226, row: 90 };
const LOOK: Record<MapNode['kind'], { color: string; icon: string }> = {
  fact: { color: 'grape', icon: 'bolt' },
  event: { color: 'gray', icon: 'file-pencil' },
  pipeline: { color: 'blue', icon: 'stack-2' },
};
/** The states a card counts, when there is any in them. */
const COUNTED: Exclude<WorkloadState, 'completed'>[] = ['queued', 'running', 'failed'];
/** Below this the names cannot be read, so on a phone the map opens at its left edge instead of whole. */
const OPEN_SCALE = 0.45;
/** How strongly what is not of the chosen card's chain is drawn. */
const ASIDE_OPACITY = 0.15;

/** Where a node's card stands: level with the others of its row, whatever its height. */
const boxOf = ({ kind, pos: [x, y] }: MapNode): GraphBox => ({ x, y: y + (HEIGHT.pipeline - HEIGHT[kind]) / 2, width: WIDTH, height: HEIGHT[kind] });

/**
 * Every pipeline and what it waits for, as one graph read from left to right: a fact or a raw
 * event, the pipelines it starts, and the facts that follow from them. A card chosen brings out
 * what leads to it and what follows from it.
 */
export function PipelineMap({ definitions, rows }: Props) {
  const graph = useMemo(() => pipelineGraph(definitions, PLACES), [definitions]);
  const [picked, setPicked] = useState<string | null>(null);
  // A definition taken away meanwhile leaves nothing chosen.
  const chosen = picked !== null && graph.nodes.has(picked) ? picked : null;
  const chain = useMemo(() => chosen === null ? null : chainOf(graph, chosen), [graph, chosen]);
  const nodes = [...graph.nodes.values()];
  const view = useGraphView({ cards: nodes.map(boxOf), minScale: 0.1, openScale: OPEN_SCALE });

  const byName = new Map(definitions.map((def) => [def.name, def]));
  const counts = new Map(rows.map((row) => [row.pipeline, row]));
  const local = (node: MapNode) => {
    const box = boxOf(node);
    return { ...box, ...view.toLocal(box.x, box.y) };
  };

  // The ground, but not a card or a button over it, lets go of the chosen card.
  const onGround = (event: MouseEvent) => {
    if (event.target instanceof Element && !event.target.closest('[data-node-id], a, button')) setPicked(null);
  };

  return (
    <Box h='min(75vh, 860px)' style={{ borderRadius: 'var(--mantine-radius-md)', overflow: 'hidden' }} onClick={onGround}>
      <GraphCanvas
        view={view}
        seed='pipelines'
        fitLabel='Fit every pipeline'
        wires={graph.wires.map(({ from, to, loop }) => {
          const a = local(graph.nodes.get(from)!);
          const b = local(graph.nodes.get(to)!);
          const lit = chain !== null && chain.has(from) && chain.has(to);
          return (
            <GraphWire
              key={`${from}>${to}`}
              d={wirePath(a.x + a.width, a.y + a.height / 2, b.x, b.y + b.height / 2)}
              color={lit ? 'var(--mantine-primary-color-filled)' : undefined}
              dashed={loop}
              opacity={chain === null || lit ? undefined : ASIDE_OPACITY}
            />
          );
        })}
      >
        {nodes.map((node) => {
          const def = node.kind === 'pipeline' ? byName.get(node.name) : undefined;
          return (
            <GraphCard
              key={node.id}
              id={node.id}
              box={local(node)}
              {...LOOK[node.kind]}
              title={node.name}
              tall
              chosen={node.id === chosen}
              wrong={def?.error}
              style={{ opacity: chain === null || chain.has(node.id) ? undefined : ASIDE_OPACITY }}
              lines={def && (
                <Group gap={4} wrap='nowrap' h={28}>
                  <Box style={{ flex: 1, minWidth: 0 }}>
                    <Counts def={def} row={counts.get(node.name)} />
                  </Box>
                  {/* Its own buttons: a press on them neither chooses the card nor drags the map. */}
                  <Group gap={0} wrap='nowrap' mr={-8} pos='relative' style={{ zIndex: 1 }} data-pan-ignore='' onClick={(event) => event.stopPropagation()}>
                    <TriggerPopover triggers={def.triggerRules ?? def.triggers} />
                    <Tooltip label={`Open ${node.name}`} withArrow>
                      <ActionIcon
                        component={Link}
                        to={`/system/pipelines/${encodeURIComponent(node.name)}`}
                        variant='subtle'
                        color='gray'
                        size='sm'
                        aria-label={`Open ${node.name}`}
                      >
                        <IconArrowRight size={14} />
                      </ActionIcon>
                    </Tooltip>
                  </Group>
                </Group>
              )}
            >
              <UnstyledButton
                title={def?.description}
                aria-pressed={node.id === chosen}
                aria-label={nameOf(node, def, counts.get(node.name))}
                onClick={() => setPicked(node.id === chosen ? null : node.id)}
                onFocus={(event) => event.currentTarget.matches(':focus-visible') && view.reveal(boxOf(node))}
                style={{ position: 'absolute', inset: 0, borderRadius: 'inherit' }}
              />
            </GraphCard>
          );
        })}
      </GraphCanvas>
    </Box>
  );
}

const busyStates = (row?: PipelineRow) => COUNTED.filter((state) => (row?.[state] ?? 0) > 0);

/** A card in words: its name, and what is wrong with its pipeline or what it has on hand. */
const nameOf = (node: MapNode, def?: PipelineSummary, row?: PipelineRow): string =>
  [node.name, ...def?.error ? ['its definition cannot be read'] : busyStates(row).map((state) => `${row![state]} ${WORKLOAD_LABELS[state].toLowerCase()}`)].join(', ');

/** What a pipeline has on hand, or, with nothing, what it does. */
function Counts({ def, row }: { def: PipelineSummary; row?: PipelineRow }) {
  const busy = busyStates(row);
  if (def.error) return <Text size='xs' c='red' truncate>its definition cannot be read</Text>;
  if (busy.length === 0) return <Text size='xs' c='dimmed' truncate title={def.description}>{def.description}</Text>;
  return (
    <Group gap={10} wrap='nowrap'>
      {busy.map((state) => (
        <Group key={state} gap={4} wrap='nowrap'>
          <Box w={6} h={6} style={{ borderRadius: 2, background: WORKLOAD_COLORS[state] }} />
          <Text size='xs' style={{ whiteSpace: 'nowrap' }}>{row![state].toLocaleString()} {WORKLOAD_LABELS[state].toLowerCase()}</Text>
        </Group>
      ))}
    </Group>
  );
}
