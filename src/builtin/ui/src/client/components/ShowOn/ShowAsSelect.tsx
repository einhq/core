import { Select } from '@mantine/core';
import { useSignals } from '@preact/signals-react/runtime';
import { useEffect } from 'react';
import { loadShowOnDevices, setShowAs, showAsGroupname, showAsGroups, showsOnlyAsGroup } from '../../signals/show-on.ts';
import { currentUser } from '../../signals/user.ts';

/** The choice "Me" stands for: everything the user may see. */
const ME = '';

/**
 * "Show as": whether a screen or speaker is given what the user may see, or only what one of their
 * groups may (`show-as`), so a picture nobody thought to keep from the room stays out. Kept in this
 * browser. The administrator, as whom nothing goes to a screen, chooses a group.
 * Nothing when the user is in no group to show things as; the group alone when the whole sign-in
 * shows things as one.
 */
export function ShowAsSelect() {
  useSignals();
  useEffect(() => void loadShowOnDevices(), []);
  // A sign-in shown as a group gives every screen what that group may see, and nothing else.
  const signIn = currentUser.value?.showAs;
  if (signIn) {
    const name = signIn.title || signIn.groupname;
    return <Select label='Show as' description={`This sign-in shows things as ${name}.`} data={[name]} value={name} disabled />;
  }
  const groups = showAsGroups.value ?? [];
  if (groups.length === 0) return null;
  const chosen = showAsGroupname.value;
  const data = [
    ...(showsOnlyAsGroup.value ? [] : [{ value: ME, label: 'Me: all I may see' }]),
    ...groups.map((group) => ({ value: group.groupname, label: group.title || group.groupname })),
    // A group kept from before that is not among the user's now still shows, so it is seen and changed.
    ...(chosen && !groups.some((group) => group.groupname === chosen) ? [{ value: chosen, label: chosen }] : []),
  ];
  return (
    <Select
      label='Show as'
      description={chosen ? 'Only what this group may see goes to the screen.' : undefined}
      data={data}
      placeholder='Choose a group'
      value={chosen ?? (showsOnlyAsGroup.value ? null : ME)}
      onChange={(value) => setShowAs(value || null)}
      allowDeselect={false}
      comboboxProps={{ withinPortal: true }}
    />
  );
}
