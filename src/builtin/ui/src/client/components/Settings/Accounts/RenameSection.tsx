import { Alert, Button, Group, Stack, Text, TextInput } from '@mantine/core';
import { IconAlertTriangle, IconCursorText } from '@tabler/icons-react';
import { type FormEvent, useState } from 'react';
import { accountNameProblem } from '@ein/api';
import type { GroupEntry, GroupRenamed, UserEntry, UserRenamed } from '@ein/api';
import { describeNodeError } from '../../../lib/access.ts';
import { shq } from '../../../lib/shquote.ts';
import { notify } from '../../../signals/notify.ts';
import { asSentence, PanelSection } from './PanelParts.tsx';
import type { Accounts } from './useAccounts.ts';

type RenameSectionProps = {
  kind: 'user' | 'group';
  /** The username or the group's name now. */
  name: string;
  /** What a rename does, said under the title. */
  lead: string;
  users: UserEntry[];
  groups: GroupEntry[];
  run: Accounts['run'];
  /** What still has the old name after the rename that gave it this one, a line each. */
  warnings?: string[];
  onDismissWarnings: () => void;
  /** After the rename, with the new name and what still has the old one. */
  onRenamed: (name: string, warnings: string[]) => void;
};

/** A new username or group name, refused as it is typed when it is no name or an account or a group has it. */
export function RenameSection({ kind, name, lead, users, groups, run, warnings = [], onDismissWarnings, onRenamed }: RenameSectionProps) {
  const [value, setValue] = useState(name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const label = kind === 'user' ? 'Username' : 'Name';
  const next = value.trim();
  const dirty = next !== name;
  const taken = users.some((user) => user.username === next) || groups.some((group) => group.groupname === next);
  // Once it is renamed, the lists hold the new name; it is not taken by another.
  const problem = dirty && !busy ? accountNameProblem(next) ?? (taken ? 'already taken' : undefined) : undefined;

  const rename = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const renamed = await run<UserRenamed | GroupRenamed>(`${kind}-rename ${shq(name)} ${shq(next)}`);
      notify({ message: `${name} is ${next} now.`, color: 'green' });
      onRenamed(next, renamed.warnings);
    } catch (err) {
      setError(describeNodeError(err));
      setBusy(false);
    }
  };

  return (
    <PanelSection title={label} lead={lead} error={error} onDismiss={() => setError(null)}>
      <Group component='form' gap='sm' maw={520} align='flex-start' onSubmit={rename}>
        <TextInput
          aria-label={`New ${label.toLowerCase()}`}
          style={{ flex: 1 }}
          value={value}
          disabled={busy}
          autoCapitalize='none'
          autoComplete='off'
          spellCheck={false}
          error={problem && asSentence(problem)}
          onChange={(event) => setValue(event.currentTarget.value)}
        />
        <Button type='submit' variant='default' leftSection={<IconCursorText size={16} />} loading={busy} disabled={!dirty || !!problem}>Rename</Button>
      </Group>
      {warnings.length > 0 && (
        <Alert
          color='yellow'
          p='xs'
          title='Some things still have the old name'
          icon={<IconAlertTriangle size={16} />}
          withCloseButton
          closeButtonLabel='Dismiss'
          onClose={onDismissWarnings}
        >
          <Stack gap={4}>
            {warnings.map((line) => <Text key={line} size='sm' style={{ overflowWrap: 'anywhere' }}>{asSentence(line.replace(/^warning: /, ''))}</Text>)}
          </Stack>
        </Alert>
      )}
    </PanelSection>
  );
}
