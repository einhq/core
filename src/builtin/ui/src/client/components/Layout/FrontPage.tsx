import { Box, Flex, Group, Paper, Stack, Title } from '@mantine/core';
import type { ReactNode } from 'react';
import { HatField } from '../EntityDetail/HatField.tsx';
import { EinMark } from './EinMark.tsx';

/**
 * A page outside the frame that asks one thing, as a sign-in link's does: a card with EiN's name,
 * centred over the field of hats the sign-in page has.
 */
export function FrontPage({ children }: { children: ReactNode }) {
  return (
    <Flex className='mrx-pattern' data-pattern='mixed' h='100vh' w='100vw' justify='center' align='center' p='xl'>
      <Box pos='absolute' inset={0}>
        <HatField pattern='mixed' kind='backdrop' />
      </Box>
      <Paper withBorder p='xl' radius='md' w='100%' maw={420} pos='relative'>
        <Stack gap='xl'>
          <Group gap={10} wrap='nowrap'>
            <EinMark size={32} />
            <Title order={1} size='h2' fw={700} c='marine.5' style={{ fontFamily: '"Mochiy Pop One", sans-serif' }}>
              EiN
            </Title>
          </Group>
          {children}
        </Stack>
      </Paper>
    </Flex>
  );
}
