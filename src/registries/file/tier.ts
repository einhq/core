import { ETC_PATH } from '../../lib/paths.ts';
import { ResourceOptions } from '../types.ts';

/**
 * The storage tiers a file's bytes can be on, and whether what is there may be lost: then somebody
 * can make it again, and a file without its bytes reads as one never made.
 * - `safe`: the originals and the frozen versions, and every file no rule sends elsewhere.
 * - `volatile`: what EiN makes from other files or can do without, such as thumbnails, crops and transcodes,
 *   and the pieces of an unfinished upload, which its sender still has.
 * - `db`: small content kept with the nodes, as PostgreSQL large objects (comments, events, secrets).
 *
 * Where each is kept is given to `TieredFileRegistry`, by name.
 */
export const FILE_TIERS = {
  safe: { mayBeLost: false },
  volatile: { mayBeLost: true },
  db: { mayBeLost: false },
} satisfies Record<string, { mayBeLost: boolean }>;

export type FileTier = keyof typeof FILE_TIERS;

/** The names core up to 0.3.23 stored and took for a tier that has another now (`tier-rename`). */
export const OLD_TIER_NAMES: Record<string, FileTier> = { disk: 'safe' };

/** A tier by the name it has now, for a name that was stored or given. */
export const tierName = (name: string): FileTier => Object.hasOwn(OLD_TIER_NAMES, name) ? OLD_TIER_NAMES[name] : name as FileTier;

/** Whether `name` is a tier's. */
export const isFileTier = (name: string): name is FileTier => Object.hasOwn(FILE_TIERS, name);

/** Whether the content of a file on `tier` may be lost. */
export const mayBeLost = (tier: FileTier): boolean => isFileTier(tier) && FILE_TIERS[tier].mayBeLost;

/**
 * Subset of a file node's attrs relevant to tier routing. Attrs reach a
 * registry as the `opts` argument, so this extends ResourceOptions; registries
 * sit below the vfs layer and do not import its FileAttrs.
 */
type TierInput = ResourceOptions & {
  tier?: FileTier;
  sourceId?: string;
  frozen?: boolean;
};

/**
 * Resolve which storage tier a file belongs to:
 * - an explicit `tier` always wins;
 * - a file generated for / attached to another node (`sourceId`) that is not
 *   `frozen` is a regenerable rendition → `volatile`;
 * - everything else (top-level originals, frozen RAW versions) → `safe`.
 */
export const tierOf = (a: TierInput | undefined): FileTier => a?.tier ?? (a?.sourceId && !a.frozen ? 'volatile' : 'safe');

/**
 * The tier a file made at `path` is given when whoever makes it names none: `db` in `/etc`, whose small
 * files every shell, upload and service reads. Undefined elsewhere, and for one made from another file or
 * frozen, which `tierOf` tells by that.
 */
export const tierOfNew = (path: string, a: TierInput | undefined): FileTier | undefined => path.startsWith(`${ETC_PATH}/`) && !a?.sourceId && !a?.frozen ? 'db' : undefined;
