/**
 * The `path-follower` service hears of every node that is moved and has `path-moved` run each `moved-*`
 * command on PATH with the moves, a module's installed since the service started too: those made
 * together in one run, in order, none into or out of a trash, and those made while it was stopped
 * once it is started.
 */
import { assertEquals, assertStringIncludes } from '@std/assert';
import type { PathMovedAnswer } from '../../../../lib/api/node.ts';
import { ADMIN_ACCESS } from '../../../../lib/access/mod.ts';
import { PATH_FOLLOWER_QUEUE_PATH } from '../../../../lib/paths.ts';
import { createTestContext } from '../../../../testing/mod.ts';
import { PATIENCE_MS } from '../../../../testing/patience.ts';

const testCtx = createTestContext({ boot: true });

/** Bash bodies for the stub commands: one keeps what it is told, one always fails. */
const COMMANDS: Record<string, string> = {
  'moved-kept': `cat >> /m/told; echo run >> /m/runs; echo 'a script still names it' >&2`,
  'moved-broken': `echo run >> /m/broken; echo boom >&2; exit 3`,
};

Deno.test({ name: 'path-follower', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const { vfs } = await testCtx.setup();
  const client = await testCtx.server.createShellClient();
  const read = async (path: string) => await vfs.exists(ADMIN_ACCESS, path) ? (await client.execString(`cat ${path}`)).trim() : '';
  const told = async () => (await read('/m/told')).split('\n').filter((line) => line.includes('/m/')).map((line) => JSON.parse(line));
  const until = async (what: string, check: () => Promise<boolean>) => {
    for (const end = Date.now() + PATIENCE_MS; Date.now() < end;) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`${what}: not in time; told ${await read('/m/told')}`);
  };

  let shell: Awaited<ReturnType<typeof testCtx.server.createShellClient>> | undefined;
  try {
    await client.exec('mkdir -p /m/albums/One/files /m/albums/Two /opt/moved');
    for (const [name, body] of Object.entries(COMMANDS)) {
      await client.exec(`mkfile /opt/moved/${name} && chmod 755 /opt/moved/${name}`);
      await vfs.rewrite(ADMIN_ACCESS, `/opt/moved/${name}`, () => `${body}\n`);
    }
    await client.exec(`echo 'export PATH="$PATH:/opt/moved"' >> /etc/bashrc`);
    shell = await testCtx.server.createShellClient();

    await t.step('a move is passed on, whatever made it, and again while a command fails', async () => {
      assertStringIncludes(await client.execString('service status path-follower'), 'running');
      await client.execString('mv /m/albums/One /m/albums/Summer');
      await vfs.rename(ADMIN_ACCESS, '/m/albums', 'Two', '/m/albums', 'Winter');
      await until('both moves', async () => (await told()).length >= 2);
      assertEquals((await told()).slice(0, 2), [
        { from: '/m/albums/One', to: '/m/albums/Summer' },
        { from: '/m/albums/Two', to: '/m/albums/Winter' },
      ]);
      await until('the third try', async () => (await read('/m/broken')).split('\n').length === 3);
      assertStringIncludes(await read('/var/logs/services/path-follower/stdout.log'), 'a script still names it');
    });

    await t.step('what went to the trash and came back is no move, and what moves while it is stopped is told later', async () => {
      await client.execString('rm /opt/moved/moved-broken');
      await client.execString('service stop path-follower');
      await client.execString('rm -f /m/told /m/runs');
      const { entries: [entry] } = await client.execJson<{ entries: { id: string }[] }>('trash put /m/albums/Winter');
      await client.execString(`trash restore ${entry.id}`);
      await client.execString('mv /m/albums/Summer /m/albums/Autumn');
      await client.execString('mv /m/albums/Autumn/files /m/albums/Autumn/photos');
      await client.execString('service start path-follower');
      await until('the later moves', async () => (await told()).length >= 2);
      assertEquals(await told(), [
        { from: '/m/albums/Summer', to: '/m/albums/Autumn' },
        { from: '/m/albums/Autumn/files', to: '/m/albums/Autumn/photos' },
      ]);
      assertEquals(await read('/m/runs'), 'run');
    });

    await t.step('moves put back on the queue are told in the order they were made', async () => {
      await client.execString('service stop path-follower');
      await client.execString('rm -f /m/told');
      await client.execString('mv /m/albums/Autumn/photos /m/albums/Autumn/files');
      const event = { fromPath: '/m/albums/Earlier', path: '/m/albums/Autumn', timestamp: 1 };
      const queue = await vfs.open(ADMIN_ACCESS, PATH_FOLLOWER_QUEUE_PATH, { mode: 'r+' });
      await queue.write(new TextEncoder().encode(`${JSON.stringify(event)}\n`));
      await queue.close();
      await client.execString('service start path-follower');
      await until('both', async () => (await told()).length >= 2);
      assertEquals((await told()).map(({ from }) => from), ['/m/albums/Earlier', '/m/albums/Autumn/photos']);
    });

    await t.step('one stopped before it passed a move on tells of it when it is started', async () => {
      await client.execString('rm -f /m/told && mv /m/albums/Autumn /m/albums/Spring');
      await new Promise((resolve) => setTimeout(resolve, 500));
      await client.execString('service stop path-follower');
      assertEquals(await told(), []);
      await client.execString('service start path-follower');
      await until('the move', async () => (await told()).length >= 1);
      assertEquals(await told(), [{ from: '/m/albums/Autumn', to: '/m/albums/Spring' }]);
    });

    await t.step('path-moved tells them by hand, and says which failed and how to run it again', async () => {
      assertEquals(await shell!.execJson<PathMovedAnswer>("path-moved /m/a '/m/b c'"), { ok: true, followed: ['kept'], warnings: ['a script still names it'] });
      assertEquals((await told()).at(-1), { from: '/m/a', to: '/m/b c' });
      await client.exec('mkfile /opt/moved/moved-again && chmod 755 /opt/moved/moved-again');
      await vfs.rewrite(ADMIN_ACCESS, '/opt/moved/moved-again', () => 'echo boom >&2; exit 3\n');
      const late = await testCtx.server.createShellClient();
      try {
        await until('the new command found', async () => (await late.exec("path-moved /m/a '/m/b c'")).success === false);
        assertStringIncludes((await late.exec("path-moved /m/a '/m/b c'")).error ?? '', "moved-again failed: boom; run it again with: moved-again '/m/a' '/m/b c'");
      } finally {
        late.close();
      }
      assertStringIncludes((await shell!.exec('path-moved /m/a')).error ?? '', 'the old path and the new one');
    });
  } finally {
    shell?.close();
    client.close();
    await testCtx.teardown();
  }
});
