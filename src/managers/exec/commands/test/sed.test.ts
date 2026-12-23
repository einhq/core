/**
 * sed command: substitution (s///), print (p) and delete (d) with addressing,
 * driven through real shell pipelines, and -i, which edits files in place.
 */

import { assertEquals } from '@std/assert';
import { createTestContext, type ShellClient, testCommands } from '../../../../testing/mod.ts';

const testCtx = createTestContext();
let client: ShellClient;

Deno.test({
  name: 'sed command',
  sanitizeResources: false,
  sanitizeOps: false,
}, async (t) => {
  await testCtx.setup();
  client = await testCtx.server.createShellClient();
  const cmd = testCommands(client);

  try {
    await t.step('substitutes first match on each line', async () => {
      assertEquals(
        (await client.execString("seq 5 | sed 's/3/X/'")).trim().split('\n'),
        ['1', '2', 'X', '4', '5'],
      );
    });

    await t.step('first vs global', async () => {
      assertEquals((await client.execString("printf 'a a a\\n' | sed 's/a/b/'")).trim(), 'b a a');
      assertEquals((await client.execString("printf 'a a a\\n' | sed 's/a/b/g'")).trim(), 'b b b');
    });

    await t.step('Nth occurrence', async () => {
      assertEquals((await client.execString("printf 'a a a\\n' | sed 's/a/X/2'")).trim(), 'a X a');
    });

    await t.step('backreferences and whole-match &', async () => {
      // Single quotes are literal (like bash), so \2\1 reaches sed verbatim.
      assertEquals(
        (await client.execString(String.raw`printf 'wo\n' | sed -E 's/(w)(o)/\2\1/'`)).trim(),
        'ow',
      );
      assertEquals((await client.execString("printf 'x\\n' | sed 's/x/[&]/'")).trim(), '[x]');
    });

    await t.step('alternate delimiter', async () => {
      assertEquals(
        (await client.execString("printf '/usr/bin\\n' | sed 's|/usr|/opt|'")).trim(),
        '/opt/bin',
      );
    });

    await t.step('-n with /regex/p is grep-like', async () => {
      assertEquals(
        (await client.execString("seq 5 | sed -n '/[24]/p'")).trim().split('\n'),
        ['2', '4'],
      );
    });

    await t.step('delete by line-number range', async () => {
      assertEquals((await client.execString("seq 5 | sed '2,4d'")).trim().split('\n'), ['1', '5']);
    });

    await t.step('delete last line with $', async () => {
      assertEquals(
        (await client.execString("seq 5 | sed '$d'")).trim().split('\n'),
        ['1', '2', '3', '4'],
      );
    });

    await t.step('negated address keeps only matching lines', async () => {
      assertEquals((await client.execString("seq 5 | sed '/3/!d'")).trim(), '3');
    });

    await t.step('multiple commands separated by ;', async () => {
      assertEquals(
        (await client.execString("printf '# c\\nkeep \\n' | sed '/#/d; s/ *$//'")).trim(),
        'keep',
      );
    });

    await t.step('reads from a FILE argument', async () => {
      await client.exec('mkfile /sedf');
      await client.exec('echo -e "a\\nb\\nc" > /sedf');
      assertEquals((await client.execString("sed -n '2p' /sedf")).trim(), 'b');
    });

    await t.step('no script fails', async () => {
      await cmd.shouldFail('sed');
    });

    await t.step('malformed s command fails', async () => {
      await cmd.shouldFail("sed 's/a'");
    });

    /** Runs a line and gives its output, stderr included, and its exit code. */
    const run = async (line: string) => (await client.execString(`{ ${line}; } 2>&1; echo "exit $?"`)).trim();
    const put = async (path: string, text: string) => {
      await client.execString(`mkfile ${path}; printf '${text}' > ${path}`);
    };
    const read = async (path: string) => atob((await client.execString(`echo "=$(base64 -w 0 ${path})"`)).trim().slice(1));

    await t.step('-i edits each file in place, as a stream of its own, and prints nothing', async () => {
      await put('/in1', 'a\\nb\\n');
      await put('/in2', 'c\\na\\n');
      assertEquals(await run("sed -i 's/a/X/; $s/$/!/' /in1 /in2"), 'exit 0');
      assertEquals([await read('/in1'), await read('/in2')], ['X\nb!\n', 'c\nX!\n']);
      assertEquals(await run("sed -i -e 's/X/a/' /in1"), 'exit 0');
      assertEquals(await run("sed --in-place -n '1p' /in2"), 'exit 0');
      assertEquals([await read('/in1'), await read('/in2')], ['a\nb!\n', 'c\n']);
    });

    await t.step('-i starts each file outside a range the one before it left open', async () => {
      await put('/in1', 'a\\nb\\n');
      await put('/in2', 'c\\na\\nd\\n');
      assertEquals(await run("sed -i '/a/,/z/d' /in1 /in2"), 'exit 0');
      assertEquals([await read('/in1'), await read('/in2')], ['', 'c\n']);
    });

    await t.step('-i leaves a last line without a newline as it is', async () => {
      await put('/in1', 'a\\nb');
      await run("sed -i 's/b/c/' /in1");
      assertEquals(await read('/in1'), 'a\nc');
      await run("sed -i '$d' /in1");
      assertEquals(await read('/in1'), 'a\n');
    });

    await t.step('-i with a suffix keeps the original, replacing an earlier one', async () => {
      await put('/in1', 'a\\n');
      assertEquals(await run("sed -i.bak 's/a/b/' /in1"), 'exit 0');
      assertEquals([await read('/in1'), await read('/in1.bak')], ['b\n', 'a\n']);
      assertEquals(await run("sed --in-place=.bak 's/b/c/' /in1"), 'exit 0');
      assertEquals([await read('/in1'), await read('/in1.bak')], ['c\n', 'b\n']);
      await client.execString('mkdir /in1.d');
      assertEquals(await run("sed -i.d 's/c/d/' /in1"), "sed: /in1: cannot keep the original as 'in1.d', which is not a file\nexit 2");
      assertEquals(await read('/in1'), 'c\n');
    });

    await t.step('-i through a softlink edits its target and backs up its content', async () => {
      await put('/in1', 'a\\n');
      await client.execString('ln -s /in1 /inlink');
      assertEquals(await run("sed -i.old 's/a/b/' /inlink"), 'exit 0');
      assertEquals([await read('/in1'), await read('/inlink.old')], ['b\n', 'a\n']);
    });

    await t.step('-i goes on past a file it cannot edit, and leaves one that is not text alone', async () => {
      await put('/in1', 'a\\n');
      await client.execString('mkfile /inbin; echo Yf8K | base64 -d > /inbin');
      const out = await run("sed -i 's/a/b/' /missing - /inbin /in1");
      assertEquals(out.split('\n').map((line) => line.split(':')[1]?.trim()), ['/missing', '-', '/inbin', undefined]);
      assertEquals(out.split('\n').at(-1), 'exit 2');
      assertEquals(await read('/in1'), 'b\n');
      assertEquals((await client.execString('base64 /inbin')).trim(), 'Yf8K');
    });

    await t.step('-i without a file fails', async () => {
      assertEquals(await run("echo a | sed -i 's/a/b/'"), 'sed: -i needs a file to edit\nexit 2');
    });

    await t.step('an unknown option is refused by name', async () => {
      assertEquals(await run("sed -z 's/a/b/' /in1"), "sed: unknown option '-z'\nexit 2");
      assertEquals(await run("sed -nu 's/a/b/' /in1"), "sed: unknown option '-u'\nexit 2");
      assertEquals(await run("sed --follow 's/a/b/' /in1"), "sed: unknown option '--follow'\nexit 2");
      assertEquals(await run('sed -e'), "sed: option '-e' requires an argument\nexit 2");
    });

    await t.step('options are bundled, attached and given after the operands', async () => {
      assertEquals(await run('echo a | sed -nes/a/b/p'), 'b\nexit 0');
      assertEquals(await run("echo a | sed --quiet --regexp-extended --expression='s/(a)/b/p'"), 'b\nexit 0');
      assertEquals(await run("echo a | sed 's/a/b/p' -n"), 'b\nexit 0');
      assertEquals(await run("echo a | sed -e 's/a/b/' -e 's/b/c/'"), 'c\nexit 0');
    });
  } finally {
    client.close();
    await testCtx.teardown();
  }
});
