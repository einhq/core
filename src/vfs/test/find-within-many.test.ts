/** `findWithin` answers a whole map's positions, however many a registry finds. */

import { assertEquals } from '@std/assert';
import { ADMIN_ACCESS } from '../../lib/access/mod.ts';
import { RouterManager } from '../../managers/router/mod.ts';
import { MemoryPositionRegistry } from '../../registries/position/mod.ts';
import type { WithinMatch } from '../../registries/position/types.ts';
import { InMemoryStore } from '../../stores/memory/index.ts';
import { LocalNodeVFS } from '../mod.ts';

const MANY = 250_000;

class CrowdedRegistry extends MemoryPositionRegistry {
  override async findWithin(): Promise<WithinMatch[]> {
    return Array.from({ length: MANY }, (_, i) => ({ id: `p${i}`, lat: 0, lng: 0 }));
  }
}

Deno.test("findWithin answers more positions than a call takes arguments, its own and a mount's", async () => {
  const routerManager = new RouterManager();
  await routerManager.init();
  routerManager.release();
  const inner = new LocalNodeVFS(new InMemoryStore({}), routerManager, { position: new CrowdedRegistry() });
  await inner.initialize();
  const outer = new LocalNodeVFS(new InMemoryStore({}), routerManager, {});
  await outer.initialize();
  await outer.mount(ADMIN_ACCESS, '/', inner);

  try {
    const world = { north: 90, south: -90, east: 180, west: -180 };
    assertEquals((await outer.findWithin(ADMIN_ACCESS, world, MANY)).length, MANY);
  } finally {
    await outer.dispose();
    await routerManager.dispose();
  }
});
