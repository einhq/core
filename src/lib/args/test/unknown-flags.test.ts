/**
 * `parseArgs` refuses an option that is not declared, unless its caller gives an `unknown` hook.
 */

import { assertEquals, assertThrows } from '@std/assert';
import { collectUnknownFlags, parseArgs, UnknownFlagsError } from '../mod.ts';

const refused = (args: string[], options?: Parameters<typeof parseArgs>[1]): string => assertThrows(() => parseArgs(args, options), UnknownFlagsError).message;

Deno.test('an undeclared option is refused by name, long, short or in a cluster', () => {
  assertEquals(refused(['--bogus', 'x']), 'unknown flag --bogus');
  assertEquals(refused(['-Q', '2'], { boolean: ['v'] }), 'unknown flag -Q');
  assertEquals(refused(['-vQ', '2'], { boolean: ['v'] }), 'unknown flag -vQ');
  assertEquals(refused(['--one', '--two', '--one'], {}), 'unknown flag --one --two');
});

Deno.test('its value is left out of the message', () => {
  assertEquals(refused(['--pasword=secret'], { string: ['password'] }), 'unknown flag --pasword');
});

Deno.test('a negative number is refused with how to write it', () => {
  assertEquals(refused(['57.7', '-122.3']), 'unknown flag -122.3 (a negative number is written --option=-122.3, or after --)');
});

Deno.test('declared options, their aliases and everything after -- pass', () => {
  const options = { boolean: ['v'], string: ['name'], collect: ['tag'], alias: { n: 'name', v: 'verbose' } };
  assertEquals(parseArgs(['--verbose', '-n', 'a', '--tag', 'b', '--', '--bogus', '-122.3'], options)._, ['--bogus', '-122.3']);
  assertEquals(parseArgs(['-', 'x'], options)._, ['-', 'x']);
});

Deno.test('a caller with a hook of its own hears of them instead', () => {
  const unknown: string[] = [];
  assertEquals(parseArgs(['--gid=5', 'family'], { unknown: collectUnknownFlags(unknown) })._, ['family']);
  assertEquals(unknown, ['--gid=5']);
});
