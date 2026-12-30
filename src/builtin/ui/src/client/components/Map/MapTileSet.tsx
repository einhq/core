/**
 * MapTileSet — tiles a page gets by itself, such as with a command, where a map style names a server
 * of them. They are laid out as every web map's: at zoom `z`, `2^z` tiles each way, 256 pixels wide.
 *
 * Tiles drawn again, because `load` is another function or `stale` says where they are old, keep the
 * picture they have until the new one is there. One that cannot be had is asked for again in a while.
 */

// @ts-types="@types/leaflet"
import L from 'leaflet';
import { useEffect, useRef } from 'react';
import { useMap } from './context.ts';
import type { GeoBounds } from './types.ts';

export type MapTilePlace = { z: number; x: number; y: number };

export type MapTileSetProps = {
  /** The picture of a tile as a URL, a `data:` one too, or undefined for one with nothing on it. `signal` ends when the tile is not wanted any more. */
  load: (tile: MapTilePlace, signal: AbortSignal) => Promise<string | undefined>;
  /** Where tiles are old: a new list draws those that touch one of its boxes again. */
  stale?: GeoBounds[];
  /** How far out and in the map goes. */
  minZoom?: number;
  maxZoom?: number;
  /** The closest zoom there are tiles for; closer, they are made larger. */
  maxNativeZoom?: number;
  /** Makes tiles larger without smoothing them. */
  pixelated?: boolean;
};

/** How long after a failure a tile is asked for again. */
const AGAIN_MS = 10_000;

/** `from` is what its picture came from, `again` the timer of a tile that failed. */
type Drawn = { place: MapTilePlace; loading?: AbortController; from?: MapTileSetProps['load']; again?: ReturnType<typeof setTimeout> };

class TileSet extends L.GridLayer {
  private readonly drawn = new Map<HTMLImageElement, Drawn>();

  constructor(private load: MapTileSetProps['load'], private readonly pixelated: boolean, options: L.GridLayerOptions) {
    super(options);
    this.on('tileunload', (event) => {
      const tile = (event as L.TileEvent).tile as HTMLImageElement;
      const drawn = this.drawn.get(tile);
      drawn?.loading?.abort();
      clearTimeout(drawn?.again);
      this.drawn.delete(tile);
    });
  }

  override createTile(coords: L.Coords, done: L.DoneCallback): HTMLElement {
    const tile = document.createElement('img');
    tile.alt = '';
    if (this.pixelated) tile.style.imageRendering = 'pixelated';
    const drawn: Drawn = { place: { z: coords.z, x: coords.x, y: coords.y } };
    this.drawn.set(tile, drawn);
    this.fill(tile, drawn).then(() => done(undefined, tile), (error) => done(error, tile));
    return tile;
  }

  private async fill(tile: HTMLImageElement, drawn: Drawn): Promise<void> {
    drawn.loading?.abort();
    clearTimeout(drawn.again);
    const loading = drawn.loading = new AbortController();
    const { load } = this;
    try {
      const url = await load(drawn.place, loading.signal);
      if (loading.signal.aborted) return;
      if (url) {
        tile.src = url;
        await tile.decode();
      } else tile.removeAttribute('src');
      // A browser outlines a picture that has none.
      tile.style.visibility = url ? '' : 'hidden';
      drawn.from = load;
    } catch (error) {
      // A tile that has gone, or is asked for anew, has not failed.
      if (loading.signal.aborted) return;
      // What it shows is of something else.
      if (drawn.from !== load) tile.style.visibility = 'hidden';
      drawn.again = setTimeout(() => this.fill(tile, drawn).catch(() => {}), AGAIN_MS);
      throw error;
    }
  }

  /** Draws the tiles again that `touches` says. One that fails keeps its picture, unless `load` is another since. */
  again(touches: (bounds: L.LatLngBounds) => boolean): void {
    for (const [tile, drawn] of this.drawn) {
      if (touches(this.boundsOf(drawn.place))) this.fill(tile, drawn).catch(() => {});
    }
  }

  replace(load: MapTileSetProps['load']): void {
    if (load === this.load) return;
    this.load = load;
    this.again(() => true);
  }

  private boundsOf({ z, x, y }: MapTilePlace): L.LatLngBounds {
    const size = this.getTileSize();
    const corner = L.point(x * size.x, y * size.y);
    const crs = L.CRS.EPSG3857;
    return L.latLngBounds(crs.pointToLatLng(corner, z), crs.pointToLatLng(corner.add(size), z));
  }
}

export function MapTileSet({ load, stale, minZoom, maxZoom, maxNativeZoom, pixelated = false }: MapTileSetProps) {
  const map = useMap();
  const layer = useRef<TileSet | null>(null);
  const latest = useRef(load);
  latest.current = load;

  useEffect(() => {
    if (!map) return;
    const made = new TileSet(latest.current, pixelated, { noWrap: true, minZoom, maxZoom, maxNativeZoom, updateWhenZooming: false });
    made.addTo(map);
    layer.current = made;
    return () => {
      made.remove();
      layer.current = null;
    };
  }, [map, pixelated, minZoom, maxZoom, maxNativeZoom]);

  useEffect(() => layer.current?.replace(load), [load]);

  useEffect(() => {
    if (!stale?.length) return;
    const boxes = stale.map((box) => L.latLngBounds([box.south, box.west], [box.north, box.east]));
    layer.current?.again((bounds) => boxes.some((box) => box.intersects(bounds)));
  }, [stale]);

  return null;
}
