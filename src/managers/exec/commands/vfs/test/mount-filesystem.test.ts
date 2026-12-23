/**
 * `mount <path> filesystem filesPath=…`: new content for a file with other hard links is kept in the
 * store EiN runs on while it is copied in, never in the mounted folder.
 */

import { assertEquals } from '@std/assert';
import { SystemTestHarness } from '../../../../../testing/mod.ts';

const harness = new SystemTestHarness({ ssh: false, boot: true });

Deno.test({ name: 'mount filesystem', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const [folder, stores] = [await Deno.makeTempDir({ prefix: 'ein-mount-fs-' }), await Deno.makeTempDir({ prefix: 'ein-mount-fs-store-' })];
  await harness.start();
  try {
    const admin = await harness.createShellClient();
    await Deno.writeTextFile(`${folder}/notes`, 'a rowboat\n');
    await Deno.link(`${folder}/notes`, `${folder}/twin`);

    // Boot's shell knows the store's root by the one name, any other shell by the other
    for (const [n, name] of ['EIN_FILE_ROOT_PATH', 'EXTERNAL_FILE_ROOT_PATH'].entries()) {
      await t.step(`the store of ${name} keeps the content on the way`, async () => {
        const store = `${stores}/${n}`;
        const result = await admin.exec(
          `export ${name}=${store}; mkdir -p /mnt/host${n} && mount /mnt/host${n} filesystem "filesPath=${folder}" && unset ${name} && sed -i 's/$/, painted/' /mnt/host${n}/notes; echo "code=$?"`,
          { json: false },
        );
        assertEquals(String(result.data).includes('code=0'), true, JSON.stringify(result));
        assertEquals(await Deno.readTextFile(`${folder}/twin`), `a rowboat${', painted'.repeat(n + 1)}\n`);
        assertEquals((await Array.fromAsync(Deno.readDir(folder))).map((entry) => entry.name).sort(), ['notes', 'twin']);
        assertEquals((await Array.fromAsync(Deno.readDir(store))).map((entry) => entry.name), ['.ein-replacing']);
      });
    }
  } finally {
    await harness.stop();
    await Deno.remove(folder, { recursive: true });
    await Deno.remove(stores, { recursive: true });
  }
});
