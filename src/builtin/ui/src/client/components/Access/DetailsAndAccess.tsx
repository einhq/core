import { Box, Tabs } from '@mantine/core';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { TablerIcon } from '../Icon/TablerIcon.tsx';
import { DialogTabs } from '../Surface/Dialog.tsx';

/**
 * What a dialog that makes or edits something holds: its own fields under Details, and who has
 * access to it under Access (`NewAccessFields` for what is not made yet, `NodeAccessFields` for what
 * is), the two tabs in the dialog's header. Without `access` it is the fields alone.
 */
export function DetailsAndAccess({ access, children }: { access?: ReactNode; children: ReactNode }) {
  const [tab, setTab] = useState<string | null>('details');
  const details = useRef<HTMLDivElement>(null);

  // A field the browser will not submit the form for is under Details: with Access shown, nothing
  // would say what is missing. The event does not bubble.
  useEffect(() => {
    const box = details.current;
    const show = () => setTab('details');
    box?.addEventListener('invalid', show, true);
    return () => box?.removeEventListener('invalid', show, true);
  }, []);

  if (!access) return <>{children}</>;
  return (
    <Tabs value={tab} onChange={setTab}>
      <DialogTabs>
        <Tabs.List>
          <Tabs.Tab value='details' leftSection={<TablerIcon name='pencil' size={14} />}>Details</Tabs.Tab>
          <Tabs.Tab value='access' leftSection={<TablerIcon name='lock-access' size={14} />}>Access</Tabs.Tab>
        </Tabs.List>
      </DialogTabs>
      <Tabs.Panel value='details'>
        <Box ref={details}>{children}</Box>
      </Tabs.Panel>
      <Tabs.Panel value='access'>{access}</Tabs.Panel>
    </Tabs>
  );
}
