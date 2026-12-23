/** `sh` and `bash`: a script run in a shell of its own, from `-c`, a file or stdin; and `umask`. */

import { assertEquals, assertStringIncludes } from '@std/assert';
import { createTestContext } from '../../../../testing/mod.ts';

const testCtx = createTestContext();

Deno.test({ name: 'sh and bash', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  await testCtx.setup();
  const client = await testCtx.server.createShellClient();
  const out = (line: string) => client.execString(line);
  const modeOf = async (path: string) => (await client.execJson<{ mode: number }>(`props ${path}`)).mode & 0o777;

  // Where /dev/null is; the bare harness has none.
  await client.exec('mkdir -p /dev');

  try {
    await t.step('-c runs a string with its $0 and arguments', async () => {
      assertEquals(await out(`sh -c 'echo "$0 $# $1 $2"' me one 'two words'`), 'me 2 one two words\n');
      assertEquals(await out(`bash -c 'echo "$0 $#"'`), 'bash 0\n');
      assertEquals(await out(`exec sh -c 'echo hi'`), 'hi\n');
    });

    await t.step('the status is that of the script', async () => {
      assertEquals(await out(`sh -c 'exit 3'; echo code $?`), 'code 3\n');
      assertEquals(await out(`sh -c 'false'; echo code $?`), 'code 1\n');
      assertEquals(await out(`sh -c 'nothing-here' 2>/dev/null; echo code $?`), 'code 127\n');
      assertEquals(await out(`bash -c 'if' 2>/dev/null; echo code $?`), 'code 2\n');
      assertEquals(await out(`sh -c 2>/dev/null; echo code $?`), 'code 2\n');
    });

    await t.step('options: clustered, by name, and ignored ones', async () => {
      assertEquals(await out(`bash -ec 'false; echo on'; echo code $?`), 'code 1\n');
      assertEquals(await out(`bash -o pipefail -c 'false | true'; echo code $?`), 'code 1\n');
      assertEquals(await out(`bash -lc 'echo hi'`), 'hi\n');
      assertEquals(await out(`bash --nope 2>/dev/null; echo code $?`), 'code 2\n');
    });

    await t.step('it reads stdin, as a script or as the input of one', async () => {
      assertEquals(await out(`echo in | sh -c 'cat; echo after'`), 'in\nafter\n');
      assertEquals(await out(`printf 'echo "$1"\\necho two' | bash -s one`), 'one\ntwo\n');
      assertEquals(await out(`echo 'echo piped' | sh`), 'piped\n');
    });

    await t.step('a file, with its arguments', async () => {
      await client.exec(`printf 'echo "$0:$1"' > /script.sh`);
      assertEquals(await out('cd /; sh script.sh one'), 'script.sh:one\n');
      assertEquals(await out('sh /missing.sh 2>/dev/null; echo code $?'), 'code 127\n');
    });

    await t.step('nothing it sets comes back, and only the environment goes in', async () => {
      assertEquals(
        await out(`X=1; f() { echo f; }; set -e; sh -c 'X=2; cd /etc; false; f 2>/dev/null || echo none'; echo "$X"; pwd | grep -c etc || true; set +e`),
        'none\n1\n0\n',
      );
      assertEquals(await out(`Y=two sh -c 'echo $Y'`), 'two\n');
      assertEquals(await out(`sh -c 'exit 0'; echo still`), 'still\n');
    });

    await t.step('its EXIT trap runs, and scripts nest', async () => {
      assertEquals(await out(`sh -c 'trap "echo bye" EXIT; echo hi'`), 'hi\nbye\n');
      assertEquals(await out(`sh -c "sh -c 'echo deep'"`), 'deep\n');
      assertEquals(await out(`bash -c 'seq 100000' | head -n 1 | sed 's/^/line /'`), 'line 1\n');
    });

    await t.step('killing it ends the script', async () => {
      assertEquals(await out(`sh -c 'sleep 30; echo late' & kill $!; wait $!; echo ended`).then((text) => text.includes('late')), false);
    });

    await t.step('umask takes its bits from what the shell creates', async () => {
      const plain = await out('umask 022; mkdir -p /u; mkdir /u/plain >/dev/null; umask').then(() => modeOf('/u/plain'));
      await out(`sh -c 'umask 077; mkdir /u/dir; echo x > /u/file; cp /u/file /u/copy; sh -c "echo y > /u/inner"'; echo z > /u/after`);
      for (const name of ['dir', 'file', 'copy', 'inner']) assertEquals((await modeOf(`/u/${name}`)).toString(8), '700', name);
      assertEquals(await modeOf('/u/after'), plain);
      // A file already there keeps its mode, and chmod gives the one asked for.
      await out(`sh -c 'umask 077; echo x > /u/after; chmod 644 /u/file'`);
      assertEquals(await modeOf('/u/after'), plain);
      assertEquals(await modeOf('/u/file'), 0o644);
    });

    await t.step('type finds it', async () => {
      assertStringIncludes(await out('type sh'), '/sh');
    });
  } finally {
    client.close();
    await testCtx.teardown();
  }
});
