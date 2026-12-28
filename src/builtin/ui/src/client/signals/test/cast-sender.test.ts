import { assertEquals } from '@std/assert';
import { castConnected, type CastItem, castLoad, type CastState, castTrack, loadCast, onCast, requestCast } from '../cast-sender.ts';

type Track = { trackId: number; type: string; name: string };
type Playing = { media: { contentId: string; customData: unknown; tracks: Track[] }; activeTrackIds: number[] };

const text = (name: string, trackId: number): Track => ({ trackId, type: 'TEXT', name });

/** Google's script with a screen connected: what it was told to show, whether it does so, and `tell`, its word that something changed. */
const fakeCast = () => {
  const screen = {
    playing: undefined as Playing | undefined,
    asked: [] as number[][],
    refuses: false,
    silent: false,
    broken: false,
    rejoins: true,
    /** What it says goes to another of the browser's routes to it, until the session is joined by its id. */
    answersElsewhere: false,
    loaded: [] as string[],
    inserted: [] as string[][],
    tell: () => {},
  };
  type Queued = { given: [{ given: [string] }] };
  const addresses = (items: Queued[]) => items.map((each) => each.given[0].given[0]);
  class Made {
    readonly given: unknown[];
    constructor(...given: unknown[]) {
      this.given = given;
    }
  }
  const media = new Proxy({}, { get: (_, name) => /(StreamType|SegmentFormat)$/.test(String(name)) ? {} : Made });
  let stateChanged = (_event: { session: unknown; sessionState: string }) => {};
  const send = () => {
    if (screen.broken) throw new DOMException("Failed to execute 'send' on 'PresentationConnection': Presentation connection is disconnected.", 'InvalidStateError');
  };
  let session = {
    addEventListener() {},
    addMessageListener() {},
    getSessionId: () => 'one',
    getCastDevice: () => ({ friendlyName: 'Living room TV' }),
    sendMessage: () => Promise.resolve(send()),
    loadMedia: ({ given: [{ given: [contentId], customData }], queueData }: { given: [{ given: [string]; customData: unknown }]; queueData?: { items: Queued[] } }) => {
      send();
      if (screen.silent) return new Promise<undefined>(() => {});
      screen.loaded = addresses(queueData?.items ?? []);
      screen.playing = { media: { contentId, customData, tracks: [] }, activeTrackIds: [] };
      return screen.answersElsewhere ? new Promise<undefined>(() => {}) : Promise.resolve(undefined);
    },
    getMediaSession: () =>
      screen.playing && {
        ...screen.playing,
        getEstimatedTime: () => 0,
        editTracksInfo: ({ given: [ids] }: { given: [number[]] }) => {
          screen.asked.push(ids);
          if (!screen.refuses) screen.playing!.activeTrackIds = ids;
        },
        queueInsertItems: ({ given: [items] }: { given: [Queued[]] }, ok: () => void, failed: (error: unknown) => void) => {
          if (screen.refuses) return failed('invalid_parameter');
          screen.inserted.push(addresses(items));
          ok();
        },
      },
  };
  Object.assign(globalThis, {
    isSecureContext: true,
    chrome: {
      cast: {
        media,
        AutoJoinPolicy: {},
        requestSessionById: () => {
          if (!screen.rejoins) return;
          screen.broken = false;
          screen.answersElsewhere = false;
          // Another session of the framework's, of which it tells nothing.
          session = { ...session };
        },
      },
    },
    cast: {
      framework: {
        CastContext: {
          getInstance: () => ({
            setOptions() {},
            addEventListener: (_type: unknown, heard: typeof stateChanged) => stateChanged = heard,
            requestSession: () => {
              screen.broken = false;
              session = { ...session };
              stateChanged({ session, sessionState: 'SESSION_STARTED' });
              return Promise.resolve(undefined);
            },
            getCurrentSession: () => session,
          }),
        },
        CastContextEventType: {},
        SessionState: { SESSION_STARTED: 'SESSION_STARTED', SESSION_RESUMED: 'SESSION_RESUMED', SESSION_ENDED: 'SESSION_ENDED' },
        SessionEventType: {},
        RemotePlayer: class {
          readonly isConnected = true;
        },
        RemotePlayerController: class {
          addEventListener(_type: unknown, heard: () => void) {
            screen.tell = heard;
          }
        },
        RemotePlayerEventType: {},
      },
    },
    document: {
      addEventListener() {},
      createElement: () => ({}),
      head: { append: () => (globalThis as unknown as { __onGCastApiAvailable(there: boolean): void }).__onGCastApiAvailable(true) },
    },
  });
  return screen;
};

/** The sender keeps the first session it finds, so all the tests share one screen. */
const screen = fakeCast();

const film = (choices: string): CastItem => ({
  url: `https://ein.example/${choices}`,
  type: 'application/x-mpegurl',
  title: 'The Pier',
  captionsOn: false,
  custom: { path: '/f/Pier.mkv', title: 'The Pier', link: '/', page: false, choices, at: 1 },
});

Deno.test('a screen is told which subtitles to show once it knows them, again when it does not, and for what it plays alone', async () => {
  assertEquals(await loadCast(), true);
  await castLoad(film('one'));
  assertEquals(castTrack('one', 'Swedish'), true);
  assertEquals(screen.asked, [], 'it has not read the file yet');

  screen.refuses = true;
  screen.playing!.media.tracks = [text('English', 1), text('Swedish', 2)];
  screen.tell();
  screen.tell();
  assertEquals(screen.asked, [[2]], 'not at once again');
  screen.refuses = false;
  const now = performance.now;
  performance.now = () => now.call(performance) + 3_000;
  try {
    screen.tell();
    screen.tell();
  } finally {
    performance.now = now;
  }
  assertEquals(screen.asked, [[2], [2]]);

  assertEquals(castTrack('one', 'Finnish'), false, 'it has none');
  assertEquals(castTrack('one', ''), true);
  assertEquals(screen.asked.at(-1), []);

  castTrack('two', 'English');
  screen.tell();
  assertEquals(screen.asked.length, 3, 'that is of another film');
  await castLoad(film('two'));
  screen.playing!.media.tracks = [text('English', 5)];
  screen.tell();
  assertEquals(screen.playing!.activeTrackIds, [5]);
});

Deno.test('a long series goes to the screen a few episodes at a time, all of them in order', async () => {
  await loadCast();
  const series = Array.from({ length: 60 }, (_, n) => ({ ...film(`e${n}`), title: `The Pier ${'å'.repeat(200)}` }));
  const all = series.map((each) => each.url);
  await castLoad(series[0], 0, series.slice(1));
  await new Promise((resolve) => setTimeout(resolve));
  assertEquals([...screen.loaded, ...screen.inserted.flat()], all);
  assertEquals(screen.loaded.length > 1 && screen.inserted.length > 1, true);
  assertEquals([screen.loaded, ...screen.inserted].every((each) => each.length < 20), true, 'none is long');

  screen.inserted = [];
  await Promise.all([castLoad(series[0], 0, series.slice(1)), castLoad(film('two'))]);
  await new Promise((resolve) => setTimeout(resolve));
  assertEquals(screen.inserted, [], 'something else took its place');

  screen.refuses = true;
  await castLoad(series[0], 0, series.slice(1));
  await new Promise((resolve) => setTimeout(resolve));
  screen.refuses = false;
  assertEquals([screen.loaded[0], screen.inserted], [all[0], []], 'the first ones play all the same');
});

Deno.test('a screen that never answers is not waited for without end', async () => {
  await loadCast();
  screen.silent = true;
  const real = globalThis.setTimeout;
  const waits: number[] = [];
  globalThis.setTimeout = ((done: () => void, ms: number) => (waits.push(ms), real(done, 0))) as unknown as typeof setTimeout;
  try {
    assertEquals(await castLoad(film('one')).then(() => 'plays', (error: Error) => error.message), 'timeout');
  } finally {
    globalThis.setTimeout = real;
    screen.silent = false;
  }
  assertEquals(waits, [30_000]);
});

Deno.test('a screen whose connection broke is joined again and given the film, or is no longer held', async () => {
  await loadCast();
  screen.broken = true;
  await castLoad(film('one'));
  assertEquals([screen.broken, screen.playing!.media.contentId], [false, 'https://ein.example/one']);
  screen.broken = true;
  await castLoad(film('two'));
  assertEquals([screen.broken, screen.playing!.media.contentId], [false, 'https://ein.example/two'], 'a second time too');
  assertEquals(castConnected(), true);

  screen.broken = true;
  screen.rejoins = false;
  const now = performance.now;
  let later = 0;
  performance.now = () => now.call(performance) + (later += 2_000);
  try {
    assertEquals(await castLoad(film('two')).then(() => 'plays', (error: Error) => error.message), 'disconnected');
  } finally {
    performance.now = now;
  }
  assertEquals(castConnected(), false);

  await requestCast();
  assertEquals(castConnected(), true, 'chosen again');
  await castLoad(film('two'));
});

Deno.test('a screen chosen while it plays what another started has its answers come to this page', async () => {
  await loadCast();
  screen.rejoins = true;
  screen.answersElsewhere = true;
  await requestCast();
  await castLoad(film('one'));
  assertEquals([screen.answersElsewhere, screen.playing!.media.contentId], [false, 'https://ein.example/one']);

  screen.rejoins = false;
  await requestCast();
  await castLoad(film('two'));
  assertEquals([castConnected(), screen.playing!.media.contentId], [true, 'https://ein.example/two'], 'refused, it is held as it was');
  screen.rejoins = true;
});

Deno.test('a screen chosen while the one before is joined again is held, and has its answers come to this page', async () => {
  await loadCast();
  screen.broken = true;
  screen.rejoins = false;
  const before = castLoad(film('one')).catch((error: Error) => error.message);
  await new Promise((resolve) => setTimeout(resolve, 50));
  screen.rejoins = true;
  screen.answersElsewhere = true;
  await requestCast();
  await castLoad(film('two'));
  assertEquals(await before, 'disconnected');
  assertEquals([castConnected(), screen.answersElsewhere, screen.playing!.media.contentId], [true, false, 'https://ein.example/two']);
});

Deno.test('a screen that is held is told by its name', async () => {
  assertEquals(await loadCast(), true);
  let state: CastState | undefined;
  onCast((said) => state = said)();
  assertEquals([state?.connected, state?.name], [true, 'Living room TV']);
});
