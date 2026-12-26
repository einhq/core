import { Box, Text } from '@mantine/core';
import type { PipelineSummary } from '@ein/api';
import { placeNodes } from '@ein/api';
import { useMemo } from 'react';
import { useGraphView } from '../../hooks/useGraphView.ts';
import { type GraphBox, wirePath } from '../../lib/graph.ts';
import { GraphCanvas } from '../Graph/GraphCanvas.tsx';
import { GraphCard } from '../Graph/GraphCard.tsx';
import { GraphWire } from '../Graph/GraphWire.tsx';

const WIDTH = 240;
const HEIGHT = 76;
const PLACES = { column: 300, row: 96 };
/** The room above and below the steps. */
const MARGIN = 48;

/** A pipeline's steps as a graph, each wired to the steps that wait for it. */
export function PipelineSteps({ definition }: { definition: PipelineSummary }) {
  const { steps, stepDependsOn = {}, stepKinds = {}, stepDescriptions = {} } = definition;
  const places = useMemo(
    () => placeNodes(steps.map((id) => ({ id, targets: steps.filter((step) => stepDependsOn[step]?.includes(id)) })), PLACES),
    [definition],
  );
  const boxOf = (step: string): GraphBox => ({ x: places.get(step)![0], y: places.get(step)![1], width: WIDTH, height: HEIGHT });
  const view = useGraphView({ cards: steps.map(boxOf), inPage: true });
  const local = (step: string): GraphBox => ({ ...boxOf(step), ...view.toLocal(boxOf(step).x, boxOf(step).y) });
  const tall = Math.max(...steps.map((step) => boxOf(step).y)) + HEIGHT;

  return (
    <Box h={tall + MARGIN * 2} style={{ borderRadius: 'var(--mantine-radius-md)', overflow: 'hidden' }}>
      <GraphCanvas
        view={view}
        seed={`pipeline:${definition.name}`}
        fitLabel='Fit every step'
        wires={steps.flatMap((step) =>
          (stepDependsOn[step] ?? []).map((from) => {
            const a = local(from);
            const b = local(step);
            return <GraphWire key={`${from}>${step}`} d={wirePath(a.x + WIDTH, a.y + HEIGHT / 2, b.x, b.y + HEIGHT / 2)} />;
          })
        )}
      >
        {steps.map((step) => (
          <GraphCard
            key={step}
            id={step}
            box={local(step)}
            color='blue'
            icon='terminal-2'
            title={step}
            lines={
              <>
                <Text size='xs' c='dimmed' truncate title={stepDescriptions[step]}>{stepDescriptions[step]}</Text>
                <Text size='xs' c='dimmed' truncate>{stepKinds[step] ? `in line as ${stepKinds[step]}` : 'run by the engine'}</Text>
              </>
            }
          />
        ))}
      </GraphCanvas>
    </Box>
  );
}
