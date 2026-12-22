import { assertEquals } from '@std/assert';
import { groupRole, isFeatureGroup } from '../roles.ts';

Deno.test('ssh, sudo, devices and a group a module is kept to are feature groups, an audience is not', () => {
  const featured = new Set(['gamers']);
  const feature = (groupname: string) => isFeatureGroup(groupname, groupRole(groupname, undefined), featured);
  assertEquals(['ssh', 'sudo', 'devices', 'gamers'].map(feature), [true, true, true, true]);
  assertEquals(['users', 'guest', 'admin', 'family'].map(feature), [false, false, false, false]);
});
