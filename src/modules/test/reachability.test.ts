/**
 * Reachability suite — every source file under `src/` and `modules/` is reached from an entry
 * point, and every export of a reached file is used.
 *
 * Code no entry point reaches is dead even when a test or a script still imports it (wow/code.md,
 * "Dead code"), so tests, `scripts/`, `eval/` and `src/testing/` are walked from nowhere. The
 * graph and its entry points are `source-graph.ts`'s.
 */

import { assertEquals } from '@std/assert';
import { join, relative } from '@std/path';
import { CONTRACT_ENTRIES } from '../../../scripts/contract.ts';
import { REPO_ROOT } from '../repo.ts';
import { sourceGraph, unusedExports } from './source-graph.ts';

/** Files kept although nothing reaches them, each with the reason. */
const ALLOWED_FILES: Record<string, string> = {
  'src/client/testing.ts': "`@ein/testing`, the contract's harness for module tests; only tests import it",
};

/**
 * Exports kept although nothing outside tests uses them, as `path: name`, each with the reason. A
 * module's entry counts only where the module is checked out.
 */
const GAMES_KIT = 'the games kit that game modules outside EiN build on (doom, quake, duke3d, retro, craft)';
const FILMS = 'the media service for a provider of films outside EiN (cinema-files)';
const ALLOWED_EXPORTS: Record<string, string> = {
  'modules/ems/lib/client.ts: videoCopy': `${FILMS}: a film's picture passed on as it is`,
  'modules/ems/lib/client.ts: videoSubtitles': `${FILMS}: the subtitles in a film`,
  'modules/games/lib/cover.ts: keepCover': `${GAMES_KIT}: a module's list command makes and keeps each game's cover with it`,
  'modules/games/lib/png.ts: encodePng': `${GAMES_KIT}: a module encodes a game's title picture as its cover with it`,
  'modules/games/ui/adapter.ts: GameDialog': `${GAMES_KIT}: a module's dialog of its own for a game, an entry of its page's menu`,
  'modules/games/ui/card.tsx: DemoCard': `${GAMES_KIT}: a module's dashboard card`,
  'modules/games/ui/page.tsx: GamePage': `${GAMES_KIT}: a module's play route`,
  'modules/games/ui/page.tsx: gamePageHandle': `${GAMES_KIT}: a module's play route's handle`,
  'modules/games/ui/worker.ts: fetchFile': `${GAMES_KIT}: a module's page fetches a game's files with it`,
  'modules/games/ui/worker.ts: startWorkerGame': `${GAMES_KIT}: starts an engine in a worker`,
};

/** Files of the games kit that are its interface alone, so every export of theirs is for the game modules outside EiN. */
const GAMES_KIT_FILES = ['modules/games/lib/offers.ts', 'modules/games/lib/wasm-server.ts', 'modules/games/ui/keyboard.tsx', 'modules/games/ui/key-names.ts'];

/** What a provider of films outside EiN builds on: the types of its answers, its commands and its pages. */
const CINEMA_KIT_FILES = ['modules/cinema/lib/api.ts', 'modules/cinema/lib/provider.ts', 'modules/cinema/ui/provider.ts'];

/** Files whose exports are a published interface, so every one counts as used: the module contract, and the kits' own files. */
const CONTRACT = new Set([...CONTRACT_ENTRIES, 'src/client/testing.ts', ...GAMES_KIT_FILES, ...CINEMA_KIT_FILES].map((path) => join(REPO_ROOT, path)));

const graph = await sourceGraph();

Deno.test('every source file is reached from an entry point', () => {
  assertEquals(graph.sources.length > 500, true, `only found ${graph.sources.length} sources`);
  assertEquals(graph.reached.size > 500, true, `only reached ${graph.reached.size} files`);

  const dead = graph.sources
    .filter((path) => !graph.reached.has(path))
    .map((path) => relative(REPO_ROOT, path))
    .filter((path) => !Object.hasOwn(ALLOWED_FILES, path))
    .sort();
  const stale = Object.keys(ALLOWED_FILES).filter((path) => !graph.sources.includes(join(REPO_ROOT, path)) || graph.reached.has(join(REPO_ROOT, path)));

  assertEquals(dead, [], `no entry point reaches these files; delete them, or allow one in ALLOWED_FILES with a reason:\n  ${dead.join('\n  ')}`);
  assertEquals(stale, [], `ALLOWED_FILES lists files that are reached or gone:\n  ${stale.join('\n  ')}`);
});

Deno.test('every export of a reached file is used', () => {
  const found = unusedExports(graph, CONTRACT);
  const offenders = found
    .filter(({ path, name }) => !Object.hasOwn(ALLOWED_EXPORTS, `${path}: ${name}`))
    .map(({ path, name, fix }) => `${path}: ${name} — ${fix === 'unexport' ? 'only its own file uses it; drop the export' : 'nothing uses it but tests; delete it'}`);
  /** Used where such a provider is checked out, and nowhere else. */
  const isElsewhere = (key: string) => ALLOWED_EXPORTS[key].startsWith(FILMS);
  const present = (key: string) => graph.sources.includes(join(REPO_ROOT, key.slice(0, key.indexOf(': '))));
  const stale = Object.keys(ALLOWED_EXPORTS).filter((key) => present(key) && !isElsewhere(key) && !found.some(({ path, name }) => `${path}: ${name}` === key));

  assertEquals(offenders, [], `unused exports; fix them, or allow one in ALLOWED_EXPORTS with a reason:\n  ${offenders.join('\n  ')}`);
  assertEquals(stale, [], `ALLOWED_EXPORTS lists exports that are used or gone:\n  ${stale.join('\n  ')}`);
});
