import { useSignals } from '@preact/signals-react/runtime';
import { asidePath, closeFullscreen, endAside, fullscreenPath, routeBase } from '@ein/ui/signals';
import { useLayoutEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { fullscreenRouteFromSearch } from '../../lib/fullscreen-search.ts';
import { SurfaceRouter } from './SurfaceRouter.tsx';

/**
 * The shell's full-screen surface, mounted once: the route the page's `?fullscreen=` names, over
 * everything. The URL is where it lives (`signals/surface.ts`); the signal follows it, and is
 * cleared at once by a close the URL has not caught up with. Keyed by the route's first
 * segment, so moving between pictures keeps the one router and the lightbox's state.
 *
 * A route that stepped aside (`asidePath`) keeps its router too, drawn beside the one shown. One
 * opened with the same first segment takes its place: another film goes on in the same player.
 */
export function FullscreenHost() {
  useSignals();
  const route = fullscreenRouteFromSearch(useLocation().search) ?? null;
  useLayoutEffect(() => {
    fullscreenPath.value = route;
    if (route !== null && asidePath.peek() !== null && routeBase(asidePath.peek()!) === routeBase(route)) endAside();
  }, [route]);
  const path = fullscreenPath.value;
  const aside = asidePath.value;
  return (
    <>
      {aside !== null && (path === null || routeBase(aside) !== routeBase(path)) && (
        <SurfaceRouter key={routeBase(aside)} kind='fullscreen' aside path={aside} onClose={endAside} />
      )}
      {path && <SurfaceRouter key={routeBase(path)} kind='fullscreen' path={path} onClose={closeFullscreen} />}
    </>
  );
}
