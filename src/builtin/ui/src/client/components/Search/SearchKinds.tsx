import { Box, UnstyledButton } from '@mantine/core';
import { useSignals } from '@preact/signals-react/runtime';
import type { CSSProperties } from 'react';
import { kindColors } from '../../lib/entity-kind.ts';
import { kindStyleOf } from '../Icon/kindStyle.ts';

type SearchKindsProps = {
  /** The kinds an answer has, and how many of each where they could be counted. */
  kinds: readonly { kind: string; label: string; count?: number }[];
  total?: number;
  /** The one the page is narrowed to; none for all of them. */
  chosen?: string;
  onChoose: (kind: string | undefined) => void;
};

/**
 * The kinds of thing an answer holds, each with its icon in its colour and how many there are: what
 * the answer is narrowed by, and what tells the colours of its cards.
 */
export function SearchKinds({ kinds, total, chosen, onChoose }: SearchKindsProps) {
  useSignals();
  return (
    <Box className='mrx-search-kinds' role='group' aria-label='Kind'>
      <UnstyledButton aria-pressed={!chosen} onClick={() => onChoose(undefined)}>
        All <span>{total?.toLocaleString()}</span>
      </UnstyledButton>
      {kinds.map(({ kind, label, count }) => {
        const { icon: Icon, color } = kindStyleOf(kind);
        return (
          <UnstyledButton
            key={kind}
            aria-pressed={kind === chosen}
            style={kindColors(color) as CSSProperties}
            onClick={() => onChoose(kind === chosen ? undefined : kind)}
          >
            <Icon size={18} />
            {label} <span>{count?.toLocaleString()}</span>
          </UnstyledButton>
        );
      })}
    </Box>
  );
}
