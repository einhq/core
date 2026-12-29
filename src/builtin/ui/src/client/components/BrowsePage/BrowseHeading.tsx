import { Text, Title } from '@mantine/core';
import type { ReactNode } from 'react';

/** The heading over a part of a page of things, a grid or a list, as a `Shelf` has its own; `total` is how many the part holds. */
export function BrowseHeading({ total, children }: { total?: number; children: ReactNode }) {
  return (
    <Title order={2} className='mrx-browse-heading'>
      {children}
      {total !== undefined && <Text span inherit c='dimmed' fw={500}>{total.toLocaleString()}</Text>}
    </Title>
  );
}
