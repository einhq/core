import { Badge, Card, Group, Skeleton, Table, Text, Title, Tooltip } from '@mantine/core';
import type { PoolStatAnswer } from '@ein/api';
import { formatDuration } from '../../lib/format.ts';

type Props = {
  pools?: PoolStatAnswer[] | null;
};

/**
 * The lines in the work pools, one row each: a line is the `kind` a pooled step stands in, which
 * workers claim by. How much is in line, how much runs, how fast it comes and goes, when it is
 * done, how long its oldest has waited — and, for a line that is not moving, why.
 *
 * The pipeline table above counts work by pipeline; the steps that take the time run out of these
 * pools, where one pool mixes face detection with video transcodes. A line resting because EMS,
 * or another service, could not run it says so here rather than look like a slow one, and what the
 * service said is its tooltip.
 */
export function WorkLines({ pools }: Props) {
  if (!pools) return <Skeleton height={80} />;
  const now = Date.now();
  const kinds = pools
    .filter((pool) => pool.role === 'work')
    .flatMap((pool) => (pool.kinds ?? []).map((kind) => ({ pool: pool.name, ...kind })))
    .filter((kind) => kind.ready + kind.claimed > 0 || kind.perHour);
  if (kinds.length === 0) return null;

  return (
    <Card>
      <Title order={4} mb={4}>Lines</Title>
      <Text size='xs' c='dimmed' mb='sm'>Pooled steps stand in a line by what they do; a worker takes from the lines it serves.</Text>
      {/* Scrolls on its own on a phone rather than widen the page. */}
      <Table.ScrollContainer minWidth={640}>
        <Table striped>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Line</Table.Th>
              <Table.Th ta='right'>In line</Table.Th>
              <Table.Th ta='right'>Running</Table.Th>
              <Table.Th ta='right'>In</Table.Th>
              <Table.Th ta='right'>Out</Table.Th>
              <Table.Th ta='right'>Finishes in</Table.Th>
              <Table.Th ta='right'>Oldest in line</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {kinds.map((kind) => (
              <Table.Tr key={`${kind.pool}/${kind.kind}`}>
                <Table.Td>
                  <Tooltip label={`pool ${kind.pool}`} withArrow>
                    <Text size='sm' ff='monospace'>{kind.kind}</Text>
                  </Tooltip>
                </Table.Td>
                <Table.Td ta='right'>{kind.ready.toLocaleString()}</Table.Td>
                <Table.Td ta='right'>{kind.claimed.toLocaleString()}</Table.Td>
                <Table.Td ta='right'>{kind.inPerHour !== undefined ? `${kind.inPerHour.toLocaleString()}/h` : '—'}</Table.Td>
                <Table.Td ta='right'>{kind.perHour !== undefined ? `${kind.perHour.toLocaleString()}/h` : '—'}</Table.Td>
                <Table.Td ta='right'>{formatDuration(kind.etaMs)}</Table.Td>
                <Table.Td ta='right'>{kind.oldestReadyAt !== undefined ? formatDuration(now - kind.oldestReadyAt) : '—'}</Table.Td>
                <Table.Td>
                  <Group gap={4} justify='flex-end' wrap='nowrap'>
                    {kind.unservableSince !== undefined && <Badge size='xs' color='red' variant='light'>no worker</Badge>}
                    {kind.restingUntil !== undefined && (
                      <Tooltip
                        label={`next try in ${formatDuration(kind.restingUntil - now)}${kind.restingIn?.length ? `; resting in ${kind.restingIn.join(', ')}` : ''}${
                          kind.refusal ? `; ${kind.refusal.reason}` : ''
                        }`}
                        multiline
                        maw={420}
                        withArrow
                      >
                        <Badge size='xs' color='yellow' variant='light'>{kind.refusedByEms === false ? 'waiting for a service' : 'waiting for EMS'}</Badge>
                      </Tooltip>
                    )}
                    {kind.restingUntil === undefined && kind.refusal && (
                      <Tooltip label={`${formatDuration(now - kind.refusal.at)} ago: ${kind.refusal.reason}`} multiline maw={420} withArrow>
                        <Badge size='xs' color='yellow' variant='light'>{kind.refusedByEms ? 'EMS could not run one' : 'a service could not answer one'}</Badge>
                      </Tooltip>
                    )}
                  </Group>
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Table.ScrollContainer>
    </Card>
  );
}
