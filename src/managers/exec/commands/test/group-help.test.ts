import { assertEquals, assertStringIncludes } from '@std/assert';
import { SystemTestHarness } from '../../../../testing/mod.ts';

const harness = new SystemTestHarness({ ssh: false, boot: true });

Deno.test({
  name: "a group's --help says what each subcommand does",
  sanitizeResources: false,
  sanitizeOps: false,
}, async (t) => {
  await harness.start();
  const admin = await harness.createShellClient();

  await admin.exec(`mkdir -p /tmp/bin`);
  await admin.exec(
    `printf '#!bash\\narg --desc "Sweep the node"\\narg --export\\n' > /tmp/bin/access-sweep && chmod 755 /tmp/bin/access-sweep`,
  );
  await admin.exec(`printf '#!bash\\necho ran >> /tmp/ran\\n' > /tmp/bin/access-silent && chmod 755 /tmp/bin/access-silent`);

  const help = await admin.execString('export PATH="$PATH:/tmp/bin"; access --help', { json: false });

  await t.step('a command of its own', () => {
    assertEquals(/^ {2}info +Show who has access/m.test(help), true, help);
  });

  await t.step('a script that declares a spec', () => {
    assertEquals(/^ {2}sweep +Sweep the node$/m.test(help), true, help);
  });

  await t.step('a script that declares none is a bare name, and is not run', async () => {
    assertStringIncludes(help, '\n  silent\n');
    assertEquals((await admin.exec('cat /tmp/ran')).success, false);
  });

  await t.step('a daemon, which the group refuses, is not listed', async () => {
    const pipeline = await admin.execString('pipeline --help', { json: false });
    assertStringIncludes(pipeline, 'list');
    assertEquals(/^ {2}engine\b/m.test(pipeline), false, pipeline);
  });

  await harness.stop();
});
