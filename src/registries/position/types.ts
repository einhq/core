import { RegistryIf, ResourceOptions } from '../types.ts';

export type PositionResourceOptions = ResourceOptions;

export type PositionStat = {
  size: number;
};

/** Async get/set IO pair used by handles backed by external storage. */
export interface PositionAsyncIO {
  get: () => Promise<Uint8Array>;
  set: (data: Uint8Array) => Promise<void>;
}

/** A single geographic coordinate. */
export type PositionPoint = {
  lat: number;
  lng: number;
};

/**
 * JSON document stored through a position handle. A position is a point with
 * an optional radius (circle) or an optional polygon ring. When a polygon is
 * set the registry recomputes lat/lng as the polygon centroid and the polygon
 * defines the shape; radius is only meaningful without a polygon.
 */
export type PositionData = PositionPoint & {
  radius?: number;
  /** Single polygon ring (at least 3 vertices, not closed). */
  polygon?: PositionPoint[];
};

/** Geographic bounding box (viewport). */
export type GeoBounds = {
  north: number;
  south: number;
  east: number;
  west: number;
};

/** Result of a proximity search, pairing a position id with its distance in meters. */
export type NearbyMatch = {
  /** The id of the matched position. */
  id: string;
  /** Distance in meters from the query point. */
  distance: number;
};

/** Result of a bounding-box search: a position id with its point coordinate. */
export type WithinMatch = PositionPoint & {
  /** The id of the matched position. */
  id: string;
};

/**
 * What a search is limited to. A position's owners are the nodes it is a child of (a location, a
 * file); `ownerTypes` keeps the positions with an owner of one of those types, `notOwnerTypes` those
 * with none of them. Without either, every position matches.
 */
export type PositionFilter = {
  ownerTypes?: string[];
  notOwnerTypes?: string[];
};

/** Registry interface for storing and querying geographic positions. */
export interface PositionRegistryIf extends RegistryIf<PositionResourceOptions, PositionStat> {
  /**
   * Find positions within a given radius of a point.
   * Returns up to `limit` matches ordered by distance.
   */
  findNearby(lat: number, lng: number, radiusMeters?: number, limit?: number, filter?: PositionFilter): Promise<NearbyMatch[]>;

  /**
   * Find position points inside a bounding box.
   * Returns up to `limit` matches with their coordinates.
   */
  findWithin(bounds: GeoBounds, limit?: number, filter?: PositionFilter): Promise<WithinMatch[]>;

  /**
   * The positions inside a bounding box as SQL: a `SELECT` of `id`, `lat` and `lng` that a statement
   * on the same database reads from. Its values go to `bind`, which answers each one's placeholder.
   * Absent for a registry that keeps its positions outside PostgreSQL.
   */
  withinSql?(bounds: GeoBounds, filter: PositionFilter | undefined, bind: (value: unknown) => string): string;

  /**
   * Find positions whose shape contains a point: the polygon covers it, or —
   * for polygon-less positions — the point is within radius of the center.
   * Returns up to `limit` matches ordered by distance to the center.
   */
  findContaining(lat: number, lng: number, limit?: number, filter?: PositionFilter): Promise<NearbyMatch[]>;

  /**
   * The point of each of `ids`, in one lookup: a polygon's is its centroid. Ids with no stored
   * point (unknown, or cleared) are absent from the map.
   */
  getPoints(ids: string[]): Promise<Map<string, PositionPoint>>;

  /**
   * Record the types of each position's owners, replacing what it had: what `PositionFilter`
   * matches. A position with no owner gets an empty list. Ids not stored are skipped.
   */
  setOwners(owners: Map<string, string[]>): Promise<void>;

  /** Up to `limit` stored positions whose owners were never recorded. */
  unowned(limit: number): Promise<string[]>;
}
