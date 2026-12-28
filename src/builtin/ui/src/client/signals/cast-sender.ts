/**
 * Google Cast from the page itself (the Cast Web Sender SDK, Google's script), for Chrome: a session
 * with a screen near the browser that Google's Default Media Receiver plays in, which is given one
 * thing after another without the picker again, draws a video's captions (a WebVTT track) and
 * shows pictures. The browser's own Remote Playback hands a screen only the source of one video
 * element, with no captions and no pictures, and Chrome on Android lets the screen's media go when
 * that source changes (ein/core#1424); it stays for Safari (AirPlay).
 *
 * The script is fetched from Google the first time this browser casts, and at every start after
 * that, so a page opened again joins the session that plays (`ORIGIN_SCOPED`).
 */

import type { ScreenKey } from '@ein/api';

/** The script, which loads the framework (`cast.framework`) beside the base API (`chrome.cast`). */
const SDK_URL = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';

/** Kept in this browser once it has cast, so the script is loaded at start to join a session that plays. */
const CAST_BEFORE_KEY = 'ein.cast.used';

/**
 * What this browser last gave the screen, by its address: a page opened again knows it by that
 * when the receiver does not give `customData` back with what it plays.
 */
const GIVEN_KEY = 'ein.cast.given';

/** How long the script may take to say whether Cast is there. */
const SDK_LOAD_MS = 10_000;

/** The Cast media protocol's namespace, which what the screen plays is asked and told in. */
const MEDIA_NAMESPACE = 'urn:x-cast:com.google.cast.media';

/** Where the ids of the requests sent here in the media protocol start, apart from the script's own. */
const REQUEST_ID_BASE = 2 ** 30;

// The parts of Google's API used here; the script defines them on `window`.
type CastMediaInfo = {
  contentId: string;
  contentUrl?: string;
  contentType: string;
  streamType?: string;
  metadata?: unknown;
  tracks?: { trackId: number; type?: string; name?: string }[];
  textTrackStyle?: unknown;
  customData?: unknown;
  /** In seconds, as the receiver tells it. */
  duration?: number;
  hlsSegmentFormat?: string;
  hlsVideoSegmentFormat?: string;
};
type CastMedia = {
  media?: CastMediaInfo;
  activeTrackIds?: number[];
  playerState?: string;
  getEstimatedTime(): number;
  play(request: unknown, ok: () => void, failed: (error: unknown) => void): void;
  pause(request: unknown, ok: () => void, failed: (error: unknown) => void): void;
  seek(request: unknown, ok: () => void, failed: (error: unknown) => void): void;
  editTracksInfo(request: unknown, ok: () => void, failed: (error: unknown) => void): void;
  queueNext(ok: () => void, failed: (error: unknown) => void): void;
  queueInsertItems(request: unknown, ok: () => void, failed: (error: unknown) => void): void;
};
type CastSessionApi = {
  getSessionId(): string;
  getCastDevice(): { friendlyName?: string } | null;
  loadMedia(request: unknown): Promise<string | undefined>;
  getMediaSession(): CastMedia | null;
  sendMessage(namespace: string, message: unknown): Promise<string | undefined>;
  addMessageListener(namespace: string, listener: (namespace: string, message: unknown) => void): void;
  endSession(stopCasting: boolean): void;
};
type RemotePlayer = {
  isConnected: boolean;
  isMediaLoaded: boolean;
  isPaused: boolean;
  currentTime: number;
  duration: number;
  playerState: string | null;
  mediaInfo: CastMediaInfo | null;
  title: string | null;
};
type CastSessionEvents = CastSessionApi & {
  addEventListener(type: string, listener: (event: { mediaSession?: { addUpdateListener(listener: () => void): void } }) => void): void;
};
type CastContext = {
  setOptions(options: Record<string, unknown>): void;
  requestSession(): Promise<string | undefined>;
  getCurrentSession(): CastSessionEvents | null;
  endCurrentSession(stopCasting: boolean): void;
  addEventListener(type: string, listener: (event: { session?: CastSessionEvents; sessionState?: string }) => void): void;
};

/** What the receiver says it plays, in the media protocol: `media` only when it changed, or when asked. */
type MediaStatus = {
  mediaSessionId: number;
  playerState?: string;
  idleReason?: string;
  loadingItemId?: number;
  currentTime?: number;
  playbackRate?: number;
  activeTrackIds?: number[];
  media?: CastMediaInfo;
};
// deno-lint-ignore no-explicit-any
type Api = any;

type CastWindow = typeof globalThis & { __onGCastApiAvailable?: (available: boolean) => void; cast?: Api; chrome?: Api };
const page = globalThis as CastWindow;

/**
 * One thing for the screen: where it fetches it and its type, its title, whether it is live (a
 * page's stream, with no length), its captions, and what EiN keeps of it there (`custom`).
 */
export type CastItem = {
  url: string;
  type: string;
  title: string;
  live?: boolean;
  /** The WebVTT file the screen draws under a video, shown when `captionsOn`. */
  captions?: string;
  captionsOn: boolean;
  custom: CastCustom;
};

/**
 * What EiN keeps with what the screen plays, so a page opened again knows it: the file or page,
 * its title and kind, the line under its title and the URL of a picture of it, where in EiN it was sent from, the id `stream-file` keeps it by, a page's
 * stream and the keys it takes, the command that answers its `choices`, whether it is `captioned`, whether `more` follows it by itself, and when it was given (`at`, in
 * ms), which tells what the screen still reports from what was given since.
 */
export type CastCustom = {
  path: string;
  title: string;
  subtitle?: string;
  picture?: string;
  kind?: string;
  link: string;
  page: boolean;
  id?: string;
  stream?: string;
  keys?: ScreenKey[];
  choices?: string;
  captioned?: boolean;
  more?: boolean;
  at: number;
};

/** What the screen plays and how far it is, as the framework hears it; `custom` is ours when it plays something EiN gave it. */
export type CastState = {
  connected: boolean;
  /** The screen's name, as its owner gave it. */
  name?: string;
  paused: boolean;
  time: number;
  duration: number;
  /** The receiver's player: `IDLE`, `PLAYING`, `PAUSED` or `BUFFERING`; `null` while it plays nothing. */
  playerState: string | null;
  custom: CastCustom | null;
};

let loading: Promise<boolean> | undefined;
let context: CastContext | undefined;
let player: RemotePlayer | undefined;
const listeners = new Set<(state: CastState) => void>();

/** Whether the script is there and Cast works in this browser. */
export const castLoaded = (): boolean => context !== undefined;

/** Whether this browser has cast before, so the script is worth loading at start. */
export const castedBefore = (): boolean => {
  try {
    return localStorage.getItem(CAST_BEFORE_KEY) === '1';
  } catch {
    return false;
  }
};

const rememberCast = (): void => {
  try {
    localStorage.setItem(CAST_BEFORE_KEY, '1');
  } catch {
    // A browser that keeps nothing loads the script at the next tap instead.
  }
};

/**
 * Load Google's script and set Cast up, once: true when it works here. A page that is not served
 * over HTTPS, or a browser without Cast (Firefox, Safari), answers false, and the browser's own
 * Remote Playback is used instead.
 */
export const loadCast = (): Promise<boolean> =>
  loading ??= new Promise<boolean>((resolve) => {
    if (!globalThis.isSecureContext || !page.chrome || typeof document === 'undefined') return resolve(false);
    const timer = setTimeout(() => resolve(false), SDK_LOAD_MS);
    page.__onGCastApiAvailable = (available) => {
      clearTimeout(timer);
      if (available && page.cast?.framework) setUp();
      resolve(castLoaded());
    };
    const script = document.createElement('script');
    script.src = SDK_URL;
    script.async = true;
    script.onerror = () => {
      clearTimeout(timer);
      resolve(false);
    };
    document.head.append(script);
  });

const setUp = (): void => {
  const framework = page.cast.framework;
  const instance = framework.CastContext.getInstance() as CastContext;
  instance.setOptions({
    receiverApplicationId: page.chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID,
    autoJoinPolicy: page.chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED,
  });
  const remote = new framework.RemotePlayer() as RemotePlayer;
  const controller = new framework.RemotePlayerController(remote);
  controller.addEventListener(framework.RemotePlayerEventType.ANY_CHANGE, tell);
  // A session joined, as by a page opened again, may come to know what the screen plays only
  // through its media session, which the player above does not always hear of. The receiver tells
  // a sender that joins nothing of what it plays until that changes, so it is asked; where the
  // script makes no media session of the answer, the answer itself is what is known.
  const { SESSION_STARTED, SESSION_RESUMED, SESSION_ENDED } = framework.SessionState;
  instance.addEventListener(framework.CastContextEventType.SESSION_STATE_CHANGED, (event) => {
    const session = event.session;
    if (event.sessionState === SESSION_ENDED) heard = undefined;
    if (session && (event.sessionState === SESSION_STARTED || event.sessionState === SESSION_RESUMED)) hold(session);
    tell();
  });
  context = instance;
  player = remote;
  // A phone that slept, or a page left for another, may have lost its connection meanwhile.
  document.addEventListener('visibilitychange', () => {
    const session = context?.getCurrentSession();
    if (document.visibilityState !== 'visible' || !session) return;
    if (lost) void rejoin();
    else send(session, { type: 'GET_STATUS' });
  });
  tell();
};

/** How long a screen may take to be joined again. */
const REJOIN_MS = 6_000;

/** How often it is looked for meanwhile. */
const REJOIN_LOOK_MS = 20;

/**
 * Whether the connection to the screen is gone and could not be made again. The script says nothing
 * of a connection that breaks unless it was closed: it keeps its session, and each message to it throws.
 */
let lost = false;

const isLost = (error: unknown): boolean => error instanceof Error && (error.name === 'InvalidStateError' || error.message.includes('PresentationConnection'));

let rejoining: Promise<boolean> | undefined;

/** How many times a screen was chosen, which calls off a join of the session before. */
let choices = 0;

/** The sessions joined by their id. */
const joinedById = new WeakSet<CastSessionEvents>();

/** Join the session again by its id, which needs no tap: whether that worked within `ms`. */
const joinById = (ms: number): Promise<boolean> =>
  new Promise<boolean>((resolve) => {
    const before = context?.getCurrentSession();
    const id = before?.getSessionId();
    if (!id) return resolve(false);
    const end = performance.now() + ms;
    const chosen = choices;
    // The framework tells of no session resumed after one resumed: that it holds another object is what shows it.
    const look = () => {
      if (chosen !== choices) return resolve(false);
      const session = context?.getCurrentSession();
      if (session && session !== before && session.getSessionId() === id) {
        joinedById.add(session);
        hold(session);
        resolve(true);
      } else if (session?.getSessionId() !== id || performance.now() > end) resolve(false);
      else setTimeout(look, REJOIN_LOOK_MS);
    };
    page.chrome.cast.requestSessionById(id);
    look();
  });

/** Join the session again whose connection broke: whether that worked. When not, no screen is held any more. */
const rejoin = (): Promise<boolean> => {
  const chosen = choices;
  return rejoining ??= joinById(REJOIN_MS).then((joined) => {
    if (chosen !== choices) return false;
    rejoining = undefined;
    if (!joined) {
      lost = true;
      heard = undefined;
    }
    tell();
    return joined;
  });
};

/** How long Chrome may take to join a session it holds, which asks nothing of the screen. */
const ANSWERS_MS = 500;

/** While the session is joined by its id to have the screen's answers. */
let gettingAnswers: Promise<void> | undefined;

/**
 * Have the answers of the screen `session` is with come to this page. Chrome on a computer gives them
 * to the first of its routes to the screen alone, and where the receiver ran before this page chose it
 * that is not the page's own but the one Chrome keeps for what others started. A session joined by its
 * id is put on that first one. Where the page's is the first, Chrome refuses without a word, so a load
 * waits `ANSWERS_MS` and the session stays as it was.
 */
const getAnswers = (session: CastSessionEvents): void => {
  if (rejoining || gettingAnswers || joinedById.has(session) || /Android/i.test(navigator.userAgent)) return;
  const chosen = choices;
  gettingAnswers = joinById(ANSWERS_MS).then(() => {
    if (chosen !== choices) return;
    gettingAnswers = undefined;
    tell();
  });
};

/** The sessions whose media this hears. */
const heardSessions = new WeakSet<CastSessionEvents>();

/** Hear a session just joined, and ask what its screen plays. */
const hold = (session: CastSessionEvents): void => {
  lost = false;
  heard = undefined;
  refusedMedia = undefined;
  if (!heardSessions.has(session)) {
    heardSessions.add(session);
    session.addEventListener(page.cast.framework.SessionEventType.MEDIA_SESSION, (found) => {
      found.mediaSession?.addUpdateListener(tell);
      tell();
    });
    session.addMessageListener(MEDIA_NAMESPACE, hearStatus);
  }
  send(session, { type: 'GET_STATUS' });
  getAnswers(session);
};

/** What the receiver last said it plays, in the media protocol, and when (`performance.now()`). */
let heard: { status: MediaStatus; at: number } | undefined;

let requests = REQUEST_ID_BASE;

/** Send the receiver `message` in the media protocol; what it answers is heard by `hearStatus`. */
const send = (session: CastSessionApi, message: Record<string, unknown>): void => {
  // Not sent, the screen is known only through the script.
  const failed = (error: unknown) => {
    if (isLost(error)) void rejoin();
  };
  try {
    void Promise.resolve(session.sendMessage(MEDIA_NAMESPACE, { ...message, requestId: ++requests })).catch(failed);
  } catch (error) {
    failed(error);
  }
};

/** Called when the receiver gives up what it was given, after it said it took it. */
const onRefused = new Set<() => void>();

/** The media session it last gave up, by its id, which starts anew with each session. */
let refusedMedia: number | undefined;

/** Ends the load that is waited for, as one the receiver could not play. */
let refuseLoad: (() => void) | undefined;

/** Hear when the screen gives up what it plays because it cannot play it; the answer stops hearing. */
export const onCastRefused = (listener: () => void): () => void => {
  onRefused.add(listener);
  return () => onRefused.delete(listener);
};

/** A media status from the receiver: what it plays, its `media` kept from the last one while the same plays. */
const hearStatus = (_namespace: string, message: unknown): void => {
  let said: { type?: string; status?: MediaStatus[] };
  try {
    said = typeof message === 'string' ? JSON.parse(message) : message as typeof said;
  } catch {
    return;
  }
  if (said?.type !== 'MEDIA_STATUS' || !Array.isArray(said.status)) return;
  const status = said.status[0];
  // With more to play it goes on to that. It says the same again whenever it is asked.
  if (status?.playerState === 'IDLE' && status.idleReason === 'ERROR' && status.loadingItemId === undefined && status.mediaSessionId !== refusedMedia) {
    refusedMedia = status.mediaSessionId;
    if (refuseLoad) refuseLoad();
    else for (const listener of onRefused) listener();
  }
  const media = status?.media ?? (heard?.status.mediaSessionId === status?.mediaSessionId ? heard?.status.media : undefined);
  heard = status ? { status: { ...status, media }, at: performance.now() } : undefined;
  tell();
};

const isCustom = (custom: unknown): custom is CastCustom => {
  const each = custom as Partial<CastCustom> | null | undefined;
  return typeof each?.path === 'string' && typeof each.title === 'string' && typeof each.at === 'number';
};

const rememberGiven = (url: string, custom: CastCustom): void => {
  try {
    localStorage.setItem(GIVEN_KEY, JSON.stringify({ url, custom }));
  } catch {
    // Kept only by the receiver, then.
  }
};

/** What this browser last gave the screen, when the screen plays it: by its address, or by its title where the receiver gives back no address. */
const given = (info: CastMediaInfo | null | undefined, title: string | null | undefined): CastCustom | null => {
  try {
    const kept = JSON.parse(localStorage.getItem(GIVEN_KEY) ?? 'null') as { url?: string; custom?: unknown } | null;
    if (!kept?.url || !isCustom(kept.custom)) return null;
    const metadata = info?.metadata as { title?: unknown } | undefined;
    const same = kept.url === info?.contentId || kept.url === info?.contentUrl || kept.custom.title === (title || metadata?.title);
    return same ? kept.custom : null;
  } catch {
    return null;
  }
};

/**
 * What this browser last gave the screen, whatever the screen says it plays: a page's stream, whose
 * live video a receiver joined again may not name, is known by asking EiN whether it still runs.
 */
export const lastGiven = (): CastCustom | null => {
  try {
    const kept = JSON.parse(localStorage.getItem(GIVEN_KEY) ?? 'null') as { custom?: unknown } | null;
    return isCustom(kept?.custom) ? kept.custom : null;
  } catch {
    return null;
  }
};

const forgetGiven = (): void => {
  try {
    localStorage.removeItem(GIVEN_KEY);
  } catch {
    // Nothing was kept.
  }
};

const customOf = (info: CastMediaInfo | null | undefined, title: string | null | undefined): CastCustom | null =>
  isCustom(info?.customData) ? info.customData : given(info, title);

/** What the screen plays now; disconnected while the script is not there. */
const castState = (): CastState => {
  const remote = player;
  if (!remote?.isConnected || lost) return { connected: false, paused: true, time: 0, duration: NaN, playerState: null, custom: null };
  if (remote.isMediaLoaded) {
    return {
      connected: true,
      paused: remote.isPaused || remote.playerState === 'IDLE',
      time: remote.currentTime,
      duration: remote.duration > 0 ? remote.duration : NaN,
      playerState: remote.playerState,
      custom: customOf(remote.mediaInfo, remote.title),
    };
  }
  // What the player has not heard of, the media session may know, or else the receiver's own answer.
  const media = context?.getCurrentSession()?.getMediaSession();
  if (media) return playingState(media.playerState, media.getEstimatedTime(), media.media);
  if (!heard) return playingState(undefined, 0, undefined);
  const { status, at } = heard;
  const since = status.playerState === 'PLAYING' ? (performance.now() - at) / 1000 * (status.playbackRate ?? 1) : 0;
  return playingState(status.playerState, (status.currentTime ?? 0) + since, status.media);
};

/** A connected screen's state from its player's `state`, where it is and what it plays. */
const playingState = (state: string | undefined, time: number, info: CastMediaInfo | undefined): CastState => {
  if (!state || state === 'IDLE') return { connected: true, paused: true, time: 0, duration: NaN, playerState: null, custom: null };
  const duration = info?.duration ?? NaN;
  return { connected: true, paused: state === 'PAUSED', time, duration: duration > 0 ? duration : NaN, playerState: state, custom: customOf(info, null) };
};

const namedState = (): CastState => {
  const state = castState();
  const name = state.connected && context?.getCurrentSession()?.getCastDevice()?.friendlyName;
  return name ? { ...state, name } : state;
};

const tell = (): void => {
  showAskedTrack();
  const state = namedState();
  for (const listener of listeners) listener(state);
};

/** Hear what the screen plays and how far it is, at once and whenever it changes; the answer stops hearing. */
export const onCast = (listener: (state: CastState) => void): () => void => {
  listeners.add(listener);
  listener(namedState());
  return () => listeners.delete(listener);
};

/**
 * Chrome's picker of the screens near the browser, from a tap: resolves once a session has started
 * with one. Rejects with the framework's word: `cancel` when the picker was closed.
 */
export const requestCast = async (): Promise<void> => {
  if (!context) throw new Error('Cast is not loaded');
  const failed = await context.requestSession();
  if (failed) throw new Error(failed);
  const session = context.getCurrentSession();
  choices++;
  rejoining = undefined;
  gettingAnswers = undefined;
  if (session) hold(session);
  rememberCast();
};

/** Whether a session with a screen is there, to be given something without the picker. */
export const castConnected = (): boolean => player?.isConnected === true && !lost && context?.getCurrentSession() != null;

/** The captions track's id. */
const CAPTIONS_ID = 1;

/** How long before the end of what it plays the receiver starts to read what follows, in seconds. */
const PRELOAD_S = 20;

/** `item` as the receiver is told of it. */
const infoOf = (item: CastItem): CastMediaInfo => {
  const media = page.chrome.cast.media;
  const info = new media.MediaInfo(item.url, item.type) as CastMediaInfo;
  info.contentUrl = item.url;
  info.streamType = item.live ? media.StreamType.LIVE : media.StreamType.BUFFERED;
  const metadata = isPicture(item) ? new media.PhotoMediaMetadata() : new media.GenericMediaMetadata();
  metadata.title = item.title;
  if (item.custom.subtitle && !isPicture(item)) metadata.subtitle = item.custom.subtitle;
  info.metadata = metadata;
  // HLS the media service makes goes as MPEG-TS segments, which the receiver assumes only when told.
  if (/mpegurl/i.test(item.type)) {
    info.hlsSegmentFormat = media.HlsSegmentFormat.TS;
    info.hlsVideoSegmentFormat = media.HlsVideoSegmentFormat.MPEG2_TS;
  }
  if (item.captions) {
    const track = new media.Track(CAPTIONS_ID, media.TrackType.TEXT);
    Object.assign(track, { trackContentId: item.captions, trackContentType: 'text/vtt', subtype: media.TextTrackType.SUBTITLES, name: 'Transcript', language: 'und' });
    info.tracks = [track];
    const style = new media.TextTrackStyle();
    Object.assign(style, { backgroundColor: '#00000099', foregroundColor: '#FFFFFFFF', edgeType: media.TextTrackEdgeType.NONE, fontScale: 1 });
    info.textTrackStyle = style;
  }
  info.customData = item.custom;
  return info;
};

const isPicture = (item: CastItem): boolean => item.type.startsWith('image/');

/**
 * The most of what follows that one message holds, in bytes of JSON. Chrome refuses a message over
 * 32 KB.
 */
const MESSAGE_BYTES = 8 * 1024;

/** How long the receiver may take to say it plays what it was given. */
const LOAD_MS = 30_000;

/** How many loads were asked for, which tells whether one is still the last. */
let loads = 0;

/** `items` in their order, in parts of one message each. */
const inMessages = <Item>(items: Item[]): Item[][] => {
  const encoder = new TextEncoder();
  const parts: Item[][] = [];
  let bytes = Infinity;
  for (const item of items) {
    const size = encoder.encode(JSON.stringify(item)).length;
    if (bytes + size > MESSAGE_BYTES) {
      parts.push([]);
      bytes = 0;
    }
    parts.at(-1)!.push(item);
    bytes += size;
  }
  return parts;
};

/** Have the receiver play `parts` after what load number `load` gave it, a message at a time, until it refuses one or is given something else. */
const append = async (session: CastSessionApi, parts: unknown[][], load: number): Promise<void> => {
  const media = session.getMediaSession();
  if (!media) return;
  for (const items of parts) {
    if (load !== loads) return;
    const request = new page.chrome.cast.media.QueueInsertItemsRequest(items);
    await new Promise<void>((resolve, reject) => media.queueInsertItems(request, resolve, reject));
  }
};

/** The tracks the receiver shows of `item` from its start. */
const shownTracks = (item: CastItem): { activeTrackIds?: number[] } => item.captions && item.captionsOn ? { activeTrackIds: [CAPTIONS_ID] } : {};

/**
 * Give the screen in the session `item` in place of what it plays: a picture is shown, a
 * recording or video played from `start` seconds, with its captions when it has them, and a page's
 * live video as live, which the receiver plays from its newest part, with no length. The receiver
 * plays `next` after it, one by one, whether or not this page is still there: the first of them go
 * with it, the rest once it plays. A connection that broke is made again first. Rejects with the
 * receiver's word when it cannot load it, with `timeout` when it does not answer, and with
 * `disconnected` when it can no longer be reached.
 */
export const castLoad = async (item: CastItem, start = 0, next: CastItem[] = []): Promise<void> => {
  try {
    await load(item, start, next);
  } catch (error) {
    if (!isLost(error)) throw error;
    if (!await rejoin()) throw new Error('disconnected');
    await load(item, start, next);
  }
};

const load = async (item: CastItem, start: number, next: CastItem[]): Promise<void> => {
  await gettingAnswers;
  const session = context?.getCurrentSession();
  if (!session) throw new Error('no screen is connected');
  const media = page.chrome.cast.media;
  const info = infoOf(item);
  const request = new media.LoadRequest(info);
  request.autoplay = true;
  if (!isPicture(item) && !item.live) request.currentTime = start;
  Object.assign(request, shownTracks(item));
  let rest: unknown[][] = [];
  if (next.length) {
    const [items, ...later] = inMessages(
      [item, ...next].map((each, at) =>
        Object.assign(new media.QueueItem(at ? infoOf(each) : info), { autoplay: true, preloadTime: PRELOAD_S, startTime: at ? 0 : start, ...shownTracks(each) })
      ),
    );
    rest = later;
    request.queueData = Object.assign(new media.QueueData(), { items, startIndex: 0, startTime: start });
  }
  const number = ++loads;
  // An answer that comes after the time is up still counts, unless something else was given since.
  const loaded = session.loadMedia(request).then((failed) => {
    if (failed) throw new Error(failed);
    if (number !== loads) return;
    rememberGiven(item.url, item.custom);
    append(session, rest, number).catch((error) => console.warn('the screen did not take all that follows', error));
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => timer = setTimeout(() => reject(new Error('timeout')), LOAD_MS));
  let refuse = () => {};
  const refused = new Promise<never>((_, reject) => refuse = () => reject(new Error('load_failed')));
  refuseLoad = refuse;
  try {
    await Promise.race([loaded, late, refused]);
  } catch (error) {
    // The framework rejects with its word alone.
    throw typeof error === 'string' ? new Error(error) : error;
  } finally {
    clearTimeout(timer);
    if (refuseLoad === refuse) refuseLoad = undefined;
  }
};

/**
 * Call one of the media session's methods, or, where the script made none of what the receiver
 * said it plays, send it `message` in the media protocol; nothing when the screen plays nothing.
 */
const command = (call: (media: CastMedia) => void, message: Record<string, unknown>): void => {
  const session = context?.getCurrentSession();
  const media = session?.getMediaSession();
  if (media) {
    try {
      call(media);
    } catch (error) {
      if (!isLost(error)) throw error;
      void rejoin().then((joined) => {
        const again = joined && context?.getCurrentSession()?.getMediaSession();
        if (again) call(again);
      }).catch(() => {});
    }
  } else if (session && heard) send(session, { ...message, mediaSessionId: heard.status.mediaSessionId });
};

const ignore = () => {};

export const castPlay = (): void => command((media) => media.play(new page.chrome.cast.media.PlayRequest(), ignore, ignore), { type: 'PLAY' });

export const castPause = (): void => command((media) => media.pause(new page.chrome.cast.media.PauseRequest(), ignore, ignore), { type: 'PAUSE' });

/** Move what the screen plays to `seconds`. */
export const castSeek = (seconds: number): void => {
  const at = Math.max(0, seconds);
  command((media) => {
    const request = new page.chrome.cast.media.SeekRequest();
    request.currentTime = at;
    media.seek(request, ignore, ignore);
  }, { type: 'SEEK', currentTime: at });
};

/** Go on with what follows what the screen plays. */
export const castNext = (): void => command((media) => media.queueNext(ignore, ignore), { type: 'QUEUE_UPDATE', jump: 1 });

/** How often at most the receiver is asked again to show a track, and how many times, when it does not say it does. */
const TRACK_AGAIN_MS = 2_000;
const TRACK_ASKS = 5;

/**
 * The text track to show, by its name, of what the screen plays with these `choices`, until the
 * receiver says it shows it. It lists a file's own tracks only once it has read the file, and a load
 * that names one before is refused.
 */
let askedTrack: { choices: string; name: string; asks: number; at: number } | undefined;

const showAskedTrack = (): void => {
  if (!askedTrack) return;
  const { choices, name, asks, at } = askedTrack;
  const playing = playingWith(choices);
  if (!playing) return;
  const track = trackCalled(playing, name);
  const ids = track ? [track.trackId] : [];
  const shown = playing.activeTrackIds ?? [];
  if ((name && !track) || asks >= TRACK_ASKS || (shown.length === ids.length && shown.every((id) => ids.includes(id)))) {
    askedTrack = undefined;
    return;
  }
  if (asks && performance.now() - at < TRACK_AGAIN_MS) return;
  askedTrack = { choices, name, asks: asks + 1, at: performance.now() };
  showTracks(ids);
};

/** What the screen plays with these `choices` once its tracks are known, from the script's media session or the receiver's own answer. */
const playingWith = (choices: string): { media?: CastMediaInfo; activeTrackIds?: number[] } | undefined =>
  [context?.getCurrentSession()?.getMediaSession(), heard?.status]
    .find((each) => each?.media?.tracks?.length && customOf(each.media, null)?.choices === choices) ?? undefined;

const trackCalled = ({ media }: { media?: CastMediaInfo }, name: string) => media?.tracks?.find((each) => each.type === 'TEXT' && each.name === name);

/**
 * Show the text track called `name`, or none when it is empty, of what the screen plays with these
 * `choices`, as it plays on, once the receiver has read the file; false when that has no such track.
 */
export const castTrack = (choices: string, name: string): boolean => {
  const playing = playingWith(choices);
  if (name && playing && !trackCalled(playing, name)) return false;
  askedTrack = { choices, name, asks: 0, at: 0 };
  showAskedTrack();
  return true;
};

/** Show or hide the captions of what the screen plays, when it has them. */
export const castCaptions = (on: boolean): void => {
  const media = context?.getCurrentSession()?.getMediaSession();
  const playing = media ?? heard?.status;
  if (!playing?.media?.tracks?.length) return;
  const shown = playing.activeTrackIds?.includes(CAPTIONS_ID) ?? false;
  if (shown !== on) showTracks(on ? [CAPTIONS_ID] : []);
};

const showTracks = (ids: number[]): void =>
  command((each) => each.editTracksInfo(new page.chrome.cast.media.EditTracksInfoRequest(ids), ignore, ignore), { type: 'EDIT_TRACKS_INFO', activeTrackIds: ids });

/** End the session: the screen goes back to its own. */
export const castStop = (): void => {
  forgetGiven();
  heard = undefined;
  try {
    context?.endCurrentSession(true);
  } catch (error) {
    if (!isLost(error)) throw error;
    void rejoin().then((joined) => joined && context?.endCurrentSession(true)).catch(() => {});
  }
};
