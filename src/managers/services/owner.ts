import { join } from '@std/path';
import { ADMIN_ACCESS } from '../../lib/access/mod.ts';
import { ETC_PATH, MOD_PATH } from '../../lib/paths.ts';
import { NodeNotFoundError } from '../../vfs/errors.ts';
import type { NodeVFS } from '../../vfs/node-vfs.ts';

const linkAt = async (vfs: NodeVFS, path: string): Promise<string | undefined> => {
  try {
    const { softlink } = (await vfs.get(ADMIN_ACCESS, path, { follow: false })).props;
    return typeof softlink === 'string' ? softlink : undefined;
  } catch (error) {
    if (error instanceof NodeNotFoundError) return undefined;
    throw error;
  }
};

/**
 * Where the registration of the service `name` links, whether anything is there or not: directly, or
 * through the wrapper `mod setup` makes for a single-script service, whose `start.sh` is then the
 * link. Undefined for one that is no link. A read that fails throws.
 */
export const serviceLink = async (vfs: NodeVFS, servicesPath: string, name: string, etcPath: string = ETC_PATH): Promise<string | undefined> => {
  const target = await linkAt(vfs, join(servicesPath, 'available', name));
  return target === join(etcPath, 'service-scripts', name) ? await linkAt(vfs, join(target, 'start.sh')) : target;
};

/** The module that ships a service whose registration links to `target`: one in `<modPath>/<module>/services/`. */
export const moduleOfService = (target: string | undefined, modPath: string = MOD_PATH): string | undefined => {
  if (!target?.startsWith(`${modPath}/`)) return undefined;
  const [module, directory] = target.slice(modPath.length + 1).split('/');
  return directory === 'services' ? module : undefined;
};
