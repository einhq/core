/**
 * Which versions a module's dependency range takes, and how a core stands to the module API a module
 * asks for.
 */

import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { parse, parseRange } from '@std/semver';
import { CORE_API_FILE, readCoreApi } from '../../managers/exec/commands/mod/core-outdated.ts';
import { coreFit, MODULE_API_VERSION } from '../mod.ts';
import { REPO_ROOT } from '../repo.ts';
import { inRange } from '../version.ts';

Deno.test('a prerelease is in the ranges of the release it leads to', () => {
  const cases: [string, string, boolean][] = [
    ['0.6.0-dev.3', '^0.6.0', true],
    ['0.6.0-dev.3', '>=0.5.0', true],
    ['0.6.0-dev.3', '^0.5.0', false],
    ['0.5.3-dev.1', '^0.5.0', true],
    ['1.2.0-dev.1', '^1.1.0', true],
    ['1.2.0-dev.1', '>=1.2.1', false],
    ['0.6.0', '^0.6.0', true],
  ];
  for (const [version, range, expected] of cases) assertEquals(inRange(parse(version), parseRange(range)), expected, `${version} in ${range}`);
});

Deno.test('a core stands to a module as fitting, too old or too new; a range that names none says nothing', () => {
  const cases: [string | undefined, string, string | undefined][] = [
    ['^0.16.6', '0.16.7', 'fits'],
    ['^0.16.6', '0.16.5', 'too-old'],
    ['^0.15.0', '0.16.7', 'too-new'],
    ['^0.17.0', '0.16.7', 'too-old'],
    [undefined, '0.16.7', undefined],
    ['nonsense', '0.16.7', undefined],
  ];
  for (const [coreApi, api, expected] of cases) assertEquals(coreFit(coreApi, api), expected, `${api} for ${coreApi}`);
});

Deno.test('the module API of this core reads from its own file, as an older EiN reads it before an update', async () => {
  assertEquals(readCoreApi(await Deno.readTextFile(join(REPO_ROOT, CORE_API_FILE))), MODULE_API_VERSION);
});
