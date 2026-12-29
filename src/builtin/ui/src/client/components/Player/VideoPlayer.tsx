import { ActionIcon, Box, Group, Loader, Menu, Text, Tooltip } from '@mantine/core';
import { type HotkeyItem, useHotkeys } from '@mantine/hooks';
import {
  type ComponentPropsWithoutRef,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type Ref,
  type RefObject,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import { useContentRect } from '../../hooks/useContentRect.ts';
import { type MediaTransport, useMediaTransport } from '../../hooks/useMediaTransport.ts';
import { usePictureInPicture } from '../../hooks/usePictureInPicture.ts';
import { usePlayerFullscreen } from '../../hooks/usePlayerFullscreen.ts';
import { usePlayPauseKey } from '../../hooks/usePlayPauseKey.ts';
import { useShortcutHelp } from '../../hooks/useShortcutHelp.ts';
import { useVolume } from '../../hooks/useVolume.ts';
import { chapterIndex, chapterLabel, chapterSeek, chapterSegments, nextChapterStart, previousChapterStart, segmentsFit } from '../../lib/chapters.ts';
import { formatClock } from '../../lib/format.ts';
import {
  barPlacement,
  CHROME_IDLE_MS,
  chromeVisible,
  fittedPicture,
  type PictureZoom,
  subtitleBottom,
  subtitleClearOfCentre,
  subtitleFontPx,
  visiblePicture,
} from '../../lib/player-chrome.ts';
import { volumeIcon } from '../../lib/player-settings.ts';
import { previewLeft, previewSize, type StoryboardSheet, tileBackground } from '../../lib/storyboard.ts';
import { TablerIcon } from '../Icon/mod.ts';
import { Scrubber } from './Scrubber.tsx';
import { VolumeSlider } from './VolumeSlider.tsx';
import './video-player.css';

const NO_ZOOM = { scale: 1, x: 0, y: 0 };

/** What the skip buttons and `j`/`l` move by, in seconds. */
const SKIP_SECONDS = 10;

/** Half the height of a phone's centre buttons: the 64 px play button. */
const CENTRE_HALF_PX = 32;

/** How long after the fullscreen button a fullscreen counts as the one it asked for. */
const FULLSCREEN_ASKED_MS = 2000;

/** How often the subtitles are looked for while it plays. */
const SUBTITLE_MS = 80;

/** The preview frame's longer side over the timeline: a tile at its own size, smaller on a phone. */
const PREVIEW_PX = { desktop: 160, compact: 128 };

const VIDEO_SHORTCUTS = [
  { keys: 'Space', label: 'Play or pause' },
  { keys: 'k', label: 'Play or pause' },
  { keys: 'j', label: `Back ${SKIP_SECONDS} seconds` },
  { keys: 'l', label: `Forward ${SKIP_SECONDS} seconds` },
  { keys: 'shift+←', label: 'Previous chapter, when the video has chapters' },
  { keys: 'shift+→', label: 'Next chapter' },
  { keys: 'c', label: 'Subtitles on or off' },
  { keys: 'm', label: 'Mute or unmute' },
  { keys: 'p', label: 'Picture-in-picture on or off, where the browser has it' },
];

/** Those besides, of a player that fills its page. */
const PAGE_SHORTCUTS = [
  { keys: '←', label: `Back ${SKIP_SECONDS} seconds` },
  { keys: '→', label: `Forward ${SKIP_SECONDS} seconds` },
  { keys: '↑', label: 'Louder' },
  { keys: '↓', label: 'Quieter' },
  { keys: 'f', label: 'Full screen on or off' },
];

/** What ↑ and ↓ move the volume by. */
const VOLUME_STEP = 0.1;

/** Safari's own fullscreen for a video element, the only one an iPhone has. */
type WebkitVideo = HTMLVideoElement & { webkitEnterFullscreen?: () => void };

/** Orientation locking, which TypeScript's DOM types no longer carry; Android's Chrome has it. */
type LockableOrientation = ScreenOrientation & { lock?: (orientation: string) => Promise<void> };

/** What a page's own controls in the player are given. */
export type PlayerControls = {
  transport: MediaTransport;
  /** A phone's layout, with larger targets. */
  compact: boolean;
  /** The sizes of the bar's buttons and their icons. */
  buttonSize: 'lg' | 'xl';
  iconSize: number;
  /** Shows the time and frame at `seconds` over the timeline, at the pointer's x; null to stop. */
  onPoint: (seconds: number | null, clientX: number) => void;
};

export type PlayerSubtitles = {
  on: boolean;
  /** What shows at a time, drawn over the picture. */
  line: (seconds: number) => ReactNode;
  /** Turns them on or off: the key `c`, and the bar's button when they have a `label`. */
  toggle?: () => void;
  /** What they are, for the bar's button: "English". */
  label?: string;
  /**
   * The video has them as a text track too, for an iPhone's fullscreen, which is the system's player
   * where nothing of the page's shows. Told what the viewer chose there.
   */
  onNativeChoice?: (on: boolean) => void;
};

export type VideoPlayerProps = {
  /** Hands out the element, for what measures it or feeds it. */
  videoRef: (el: HTMLVideoElement | null) => void;
  /** Attributes of the element: its poster, its source. */
  video?: Omit<ComponentPropsWithoutRef<'video'>, 'children' | 'controls' | 'playsInline'>;
  /** The element's own children: its sources and tracks. */
  children?: ReactNode;
  /** Width by height, before the video itself tells. */
  aspect?: number;
  /** The length in seconds, before the video itself tells. */
  duration?: number;
  /** A second to start at. */
  startAt?: number;
  /** Start playing by itself. */
  autoPlay?: boolean;
  /** A drag on the timeline seeks once, where it ends: for a video whose seeks are slow. So it is with a `storyboard`. */
  seekOnRelease?: boolean;
  /** Why it cannot be played, shown in place of the controls. */
  failure?: string | null;
  /**
   * What plays it is somewhere else, such as a screen near the browser: `waiting` for more there, and
   * what play and pause do instead, when that is not to play this element.
   */
  remote?: { waiting: boolean; toggle?: () => void };
  subtitles?: PlayerSubtitles;
  /** The video's storyboard sheet and where to fetch it, for the frame shown over the timeline. */
  storyboard?: StoryboardSheet & { url: string };
  /** Where the video's chapters start, the first at 0. */
  chapters?: number[];
  /** A phone's layout: the transport over the middle of the picture, larger targets, no volume. */
  compact: boolean;
  /**
   * The player is all its page is for: its fullscreen is the whole page's, so menus and dialogs stay in
   * sight, and the arrow keys and `f` are its own.
   */
  wholePage?: boolean;
  /** At the top, coming and going with the controls, and staying where there are none: the way out, and what plays. */
  top?: ReactNode;
  /** The page's own buttons, in the bar before the subtitles'. */
  buttons?: (player: PlayerControls) => ReactNode;
  /** Items for a phone's menu of what does not fit the bar. */
  menuItems?: ReactNode;
  /** A row in the bar over the timeline. */
  aboveTimeline?: (player: PlayerControls) => ReactNode;
  /** Drawn at the timeline, above its track. */
  overTimeline?: (player: PlayerControls) => ReactNode;
  /** Something of the page's holds the controls on screen: an open menu, or work in the bar. */
  pinned?: boolean;
  /** The bar is tall enough to reach a phone's centre buttons, so they go, and play moves into the bar. */
  tallBar?: boolean;
  /** Over everything, wherever the controls are; `bottom: var(--mrx-video-clear)` is right above where the bar goes. */
  overlay?: ReactNode;
  /** A zoom of the picture about the player's centre, and the transition it glides there by. The controls and subtitles follow the picture's edge as far as the view's. */
  zoom?: PictureZoom & { transition?: string };
  /** What is drawn on the picture and moves with it under the zoom. */
  pictureOverlay?: ReactNode;
  /** Takes the toggle of the player's own fullscreen; `lock` turns the screen sideways for a wide video. */
  fullscreenToggle?: Ref<(lock: boolean) => void>;
  /** The page around it is in fullscreen already: the player's button is the way out of that one. */
  inFullscreen?: boolean;
  /** `false` for the picture and its subtitles alone. */
  controls?: boolean;
  /** `false` for no play button over the paused picture. */
  bigPlay?: boolean;
  /** Off while a dialog over the player has the keys. */
  keysEnabled?: boolean;
  /** Where Space and `k` are the player's, besides the page itself (`usePlayPauseKey`). */
  ownKeys?: (target: Element) => boolean;
  /** How much of the player's bottom edge something of the page's lies over. */
  coveredBottom?: number;
  /** The playhead as it moves, and a seek for the page (`useMediaTransport`). */
  onPosition?: (seconds: number) => void;
  onAttach?: (seekAndPlay: (seconds: number) => void) => () => void;
  onEnded?: () => void;
  /** It cannot play on its own: the browser wants a gesture first. */
  onStalled?: () => void;
  /** It started, or started again. */
  onPlay?: () => void;
};

/**
 * A video with controls of our own over it, for any page.
 *
 * Our own rather than the browser's for what the browser's cannot do: buttons of the page's in the
 * bar, subtitles drawn as the page likes, a timeline its gestures and keys can live beside, and the
 * same transport as an audio player (`useMediaTransport`). The controls fade while it plays: after a
 * mouse stops moving, or a tap; they stay while it is paused, scrubbed, pointed at or tabbed
 * through. The bar sits under the picture when the letterbox has the room, and over its bottom edge
 * otherwise.
 *
 * What the browser's controls offered besides is kept: the volume (on a desktop; a phone has its
 * buttons) and picture-in-picture, where the browser has it.
 */
export function VideoPlayer({
  videoRef,
  video: attributes,
  children,
  aspect,
  duration: knownDuration,
  startAt,
  autoPlay = false,
  seekOnRelease = false,
  failure = null,
  remote,
  subtitles,
  storyboard,
  chapters,
  compact,
  wholePage = false,
  top,
  buttons,
  menuItems,
  aboveTimeline,
  overTimeline,
  pinned = false,
  tallBar = false,
  overlay,
  zoom = NO_ZOOM,
  pictureOverlay,
  fullscreenToggle,
  inFullscreen = false,
  controls = true,
  bigPlay = true,
  keysEnabled = true,
  ownKeys,
  coveredBottom = 0,
  onPosition,
  onAttach,
  onEnded,
  onStalled,
  onPlay,
}: VideoPlayerProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const videoElRef = useRef<HTMLVideoElement | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const attachVideo = useCallback((el: HTMLVideoElement | null) => {
    videoElRef.current = el;
    videoRef(el);
  }, [videoRef]);

  // With frames to show under the finger, a drag need not seek until it ends.
  const transport = useMediaTransport(videoElRef, {
    fallbackDuration: knownDuration,
    startAt,
    autoPlay,
    seekOnRelease: seekOnRelease || storyboard !== undefined,
    onPosition,
    onAttach,
    onEnded,
    onPlay,
    onRefused: onStalled,
  });
  const { position, duration, skip } = transport;
  // While what plays it elsewhere waits for more, the element stands with it but counts as playing.
  const playing = transport.playing || remote?.waiting === true;
  const toggle = remote?.toggle ?? transport.toggle;
  usePlayPauseKey(toggle, keysEnabled && failure === null, ownKeys);

  // --- the frame over the timeline: where the pointer is on it, and the sheet fetched once the video can play
  const scrubberRef = useRef<HTMLDivElement | null>(null);
  const [pointed, setPointed] = useState<{ seconds: number; x: number } | null>(null);
  const onPoint = useCallback((seconds: number | null, clientX: number) => {
    const rect = scrubberRef.current?.getBoundingClientRect();
    setPointed(seconds === null || !rect ? null : { seconds, x: clientX - rect.left });
  }, []);
  const sheetUrl = storyboard?.url;
  useEffect(() => {
    const video = videoElRef.current;
    if (!video || !sheetUrl) return;
    const warm = () => {
      new Image().src = sheetUrl;
    };
    if (video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) warm();
    else video.addEventListener('canplay', warm, { once: true });
    return () => video.removeEventListener('canplay', warm);
  }, [sheetUrl]);

  // --- the controls' visibility
  const [active, setActive] = useState(true);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const idleTimerRef = useRef<number | undefined>(undefined);
  const pointerTypeRef = useRef('mouse');
  const poke = useCallback((kind: keyof typeof CHROME_IDLE_MS) => {
    setActive(true);
    globalThis.clearTimeout(idleTimerRef.current);
    idleTimerRef.current = globalThis.setTimeout(() => setActive(false), CHROME_IDLE_MS[kind]);
  }, []);
  useEffect(() => {
    poke('mouse');
    return () => globalThis.clearTimeout(idleTimerRef.current);
  }, [poke]);
  const visible = failure === null && chromeVisible({ paused: !playing, scrubbing: transport.scrubbing, hovered, focused, menuOpen: menuOpen || pinned }, active, controls);

  // A clicked button keeps the focus; only a keyboard user's focus (`:focus-visible`) holds the
  // controls, on the bar or on a phone's centre buttons.
  const trackFocus = useCallback(() => {
    requestAnimationFrame(() => setFocused(rootRef.current?.querySelector('[data-video-controls]:focus-visible, [data-video-controls] :focus-visible') != null));
  }, []);

  // --- geometry
  const [box, setBox] = useState({ width: 0, height: 0 });
  const [barHeight, setBarHeight] = useState(0);
  useEffect(() => {
    const root = rootRef.current;
    const bar = barRef.current;
    if (!root) return;
    // The bar's own height, without the shade it gets over the picture: where it goes is decided
    // from this, so it must not depend on where it went last.
    const observer = new ResizeObserver(() => {
      setBox({ width: root.clientWidth, height: root.clientHeight });
      if (bar) setBarHeight(bar.offsetHeight - parseFloat(getComputedStyle(bar).paddingTop || '0'));
    });
    observer.observe(root);
    if (bar) observer.observe(bar, { box: 'border-box' });
    return () => observer.disconnect();
  }, []);
  const contentRect = useContentRect(videoElRef);
  // Before the video knows its size, the page's: the controls and subtitles have somewhere to be.
  const fitted = contentRect ?? fittedPicture(box, aspect);
  // What of it is on screen under the zoom: the controls and subtitles go by that.
  const picture = visiblePicture(fitted, box, zoom);
  const pictureBottom = picture.top + picture.height;
  const placement = barPlacement(picture, box.height, barHeight);
  // From the player's bottom edge to the top of the bar, shown or not, so nothing jumps as it fades.
  const barTop = box.height - pictureBottom + (placement === 'overlay' ? barHeight : 0);
  const barShown = failure === null && controls && (visible || placement === 'below');
  const barOverPicture = barShown && placement === 'overlay' ? barHeight : 0;
  const centre: CSSProperties = { left: picture.left + picture.width / 2, top: picture.top + picture.height / 2, transform: 'translate(-50%, -50%)' };
  const centreShown = compact && !tallBar && visible && failure === null && controls;
  const subtitlePx = subtitleFontPx(fitted);
  const belowSubtitles = subtitleBottom(picture, box.height, barOverPicture, coveredBottom);
  const subtitlesAt = centreShown ? subtitleClearOfCentre(belowSubtitles, picture, box.height, subtitlePx, CENTRE_HALF_PX) : belowSubtitles;
  // The bar cannot show without controls or over a video that failed; then it leaves the tab order,
  // or a Tab would put the arrow keys on a timeline nobody can see.
  const unreachable = !controls || failure !== null;

  // --- the element's own state: sound, readiness
  // The volume is remembered across files and visits (useVolume).
  const { volume, muted, canSetVolume, toggleMute, changeVolume } = useVolume(videoElRef);
  const [ready, setReady] = useState(false);
  const pip = usePictureInPicture(videoElRef);
  useEffect(() => {
    const video = videoElRef.current;
    if (!video) return;
    const onMetadata = () => setReady(true);
    const onEmptied = () => setReady(false);
    video.addEventListener('loadedmetadata', onMetadata);
    video.addEventListener('emptied', onEmptied);
    if (video.readyState >= HTMLMediaElement.HAVE_METADATA) setReady(true);
    return () => {
      video.removeEventListener('loadedmetadata', onMetadata);
      video.removeEventListener('emptied', onEmptied);
    };
  }, []);

  // --- fullscreen
  // An iPhone has no fullscreen for a page, only Safari's player for the video itself, which throws
  // until the video has its metadata.
  const nativeFullscreenOnly = !document.fullscreenEnabled && 'webkitEnterFullscreen' in HTMLVideoElement.prototype;
  const { fullscreen, toggle: togglePlayerFullscreen } = usePlayerFullscreen(rootRef, wholePage);
  const lockAskedAtRef = useRef(0);
  const lockedRef = useRef(false);
  // A finger, on the player or on the page's button, asks for the screen to turn with it.
  const toggleFullscreen = useCallback((touch = pointerTypeRef.current !== 'mouse') => {
    const video = videoElRef.current as WebkitVideo | null;
    if (nativeFullscreenOnly) {
      if (ready) video?.webkitEnterFullscreen?.();
      return;
    }
    lockAskedAtRef.current = !fullscreen && touch ? performance.now() : 0;
    togglePlayerFullscreen();
  }, [fullscreen, nativeFullscreenOnly, ready, togglePlayerFullscreen]);
  useImperativeHandle(fullscreenToggle, () => (lock: boolean) => toggleFullscreen(lock), [toggleFullscreen]);
  const exitsFullscreen = fullscreen || inFullscreen;
  // A page in fullscreen does not turn the phone: a landscape video on an upright phone would stay
  // small, so the screen is locked to landscape while it lasts, where the browser allows it — only
  // for a fullscreen this player's own button asked for, and given back when it ends or the
  // player goes.
  useEffect(() => {
    const orientation = screen.orientation as LockableOrientation | undefined;
    const release = () => {
      if (!lockedRef.current) return;
      lockedRef.current = false;
      try {
        orientation?.unlock();
      } catch {
        // nothing was locked
      }
    };
    if (!fullscreen) return release();
    const asked = performance.now() - lockAskedAtRef.current < FULLSCREEN_ASKED_MS;
    lockAskedAtRef.current = 0;
    const video = videoElRef.current;
    if (asked && video && video.videoWidth > video.videoHeight && orientation?.lock) {
      orientation.lock('landscape').then(() => {
        lockedRef.current = true;
      }, () => {});
    }
    return release;
  }, [fullscreen]);

  // The native track shows only inside Safari's own fullscreen, and only with subtitles on; Safari can
  // switch a track on by itself from the system's caption setting, which would draw it under ours.
  const subtitlesRef = useRef(subtitles);
  subtitlesRef.current = subtitles;
  const hasTrack = subtitles?.onNativeChoice !== undefined;
  useEffect(() => {
    const video = videoElRef.current;
    if (!video || !hasTrack) return;
    const tracks = video.textTracks;
    let native = false;
    const settle = () => {
      const mode = native && subtitlesRef.current?.on ? 'showing' : 'disabled';
      for (const track of Array.from(tracks)) if (track.mode !== mode) track.mode = mode;
    };
    const onBegin = () => {
      native = true;
      settle();
    };
    // What the viewer chose in Safari's player is what they have when they come back.
    const onEnd = () => {
      const shown = Array.from(tracks).some((track) => track.mode === 'showing');
      native = false;
      subtitlesRef.current?.onNativeChoice?.(shown);
      settle();
    };
    const onChange = () => {
      if (!native) settle();
    };
    video.addEventListener('webkitbeginfullscreen', onBegin);
    video.addEventListener('webkitendfullscreen', onEnd);
    tracks.addEventListener('change', onChange);
    tracks.addEventListener('addtrack', settle);
    settle();
    return () => {
      video.removeEventListener('webkitbeginfullscreen', onBegin);
      video.removeEventListener('webkitendfullscreen', onEnd);
      tracks.removeEventListener('change', onChange);
      tracks.removeEventListener('addtrack', settle);
    };
  }, [hasTrack]);

  // --- chapters: one start is no chapters at all
  const starts = chapters && chapters.length > 1 ? chapters : undefined;
  const goChapter = useCallback((direction: 'previous' | 'next') => {
    if (!starts) return;
    const t = videoElRef.current?.currentTime ?? 0;
    const target = direction === 'next' ? nextChapterStart(starts, t) : previousChapterStart(starts, t);
    if (target !== null) transport.seek(chapterSeek(target));
  }, [starts, transport]);
  const atLastChapter = starts ? chapterIndex(starts, position) === starts.length - 1 : true;
  // A tape's hundreds of chapters cannot each be a piece of the timeline on a phone: then a tick at each start.
  const timelineWidth = Math.max(0, box.width - (compact ? 48 : 24));
  const segmented = starts !== undefined && segmentsFit(starts, duration, timelineWidth);

  // --- keys
  useShortcutHelp('Video', wholePage ? [...VIDEO_SHORTCUTS, ...PAGE_SHORTCUTS] : VIDEO_SHORTCUTS);
  const press = (act: () => void) => () => {
    act();
    poke('mouse');
  };
  // Silence counts as no volume, so louder starts from there.
  const louder = (by: number) => changeVolume(Math.min(Math.max((muted ? 0 : volume) + by, 0), 1));
  useHotkeys(
    keysEnabled && failure === null
      ? [
        ['j', press(() => skip(-SKIP_SECONDS))],
        ['l', press(() => skip(SKIP_SECONDS))],
        ['m', press(toggleMute)],
        ['c', () => subtitles?.toggle?.()],
        ['p', () => pip.supported && ready && pip.toggle()],
        // With Shift the arrows go by chapter; without, they may be the page's.
        ['shift+ArrowLeft', press(() => goChapter('previous'))],
        ['shift+ArrowRight', press(() => goChapter('next'))],
        ...(wholePage
          ? [
            ['ArrowLeft', press(() => skip(-SKIP_SECONDS))],
            ['ArrowRight', press(() => skip(SKIP_SECONDS))],
            ['ArrowUp', press(() => louder(VOLUME_STEP))],
            ['ArrowDown', press(() => louder(-VOLUME_STEP))],
            ['f', () => toggleFullscreen(false)],
          ] satisfies HotkeyItem[]
          : []),
      ]
      : [],
  );

  // --- the picture's own clicks: play and pause with a mouse, show and hide the controls with a finger
  // A menu or dialog of the page's is drawn elsewhere in the document, and its clicks still come here through React.
  const elsewhere = (target: EventTarget) => target instanceof Node && !rootRef.current?.contains(target);
  const onControls = (target: EventTarget) => elsewhere(target) || (target instanceof Element && target.closest('[data-video-controls]') !== null);
  const onClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!controls || failure !== null || onControls(event.target)) return;
    if (pointerTypeRef.current === 'mouse') {
      toggle();
      poke('mouse');
      return;
    }
    if (visible) {
      globalThis.clearTimeout(idleTimerRef.current);
      setActive(false);
    } else {
      poke('touch');
    }
  };
  const onDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    // Two taps arrive as a dblclick too; a finger has the button. The big play button counts as
    // the picture: the first click of a double-click pauses, and the second lands on it.
    const onBar = event.target instanceof Element && event.target.closest('.mrx-video-bar, .mrx-video-centre, .mrx-video-top') !== null;
    if (!controls || pointerTypeRef.current !== 'mouse' || onBar || elsewhere(event.target)) return;
    toggleFullscreen(false);
  };

  const iconSize = compact ? 24 : 20;
  const buttonSize = compact ? 'xl' : 'lg';
  const waiting = (transport.buffering && playing || remote?.waiting) && !transport.scrubbing && failure === null;
  const playIcon = playing ? 'player-pause-filled' : 'player-play-filled';
  const playLabel = playing ? 'Pause' : 'Play';
  // Controls never take the focus from a click or a tap, so the page's arrow keys stay its own.
  const keepFocus = (event: ReactMouseEvent) => event.preventDefault();

  const player: PlayerControls = { transport, compact, buttonSize, iconSize, onPoint };

  return (
    <Box
      ref={rootRef}
      data-video-player
      onPointerDown={(event) => {
        pointerTypeRef.current = event.pointerType;
      }}
      // A finger on the controls is a sign of the viewer as much as a tap on the picture: a tap on
      // +10, or the end of a scrub, keeps them up for another while.
      onPointerUp={(event) => {
        if (event.pointerType !== 'mouse' && onControls(event.target)) poke('touch');
      }}
      onPointerMove={(event) => {
        if (event.pointerType === 'mouse') poke('mouse');
      }}
      onClick={onClick}
      onDoubleClick={onDoubleClick}
      className='mrx-video-player'
      // In fullscreen the pointer goes with an idle mouse, whatever the controls are doing.
      style={{ cursor: (fullscreen || wholePage && !visible) && !active && !hovered ? 'none' : undefined, '--mrx-video-clear': `${barTop + 16}px` } as CSSProperties}
    >
      {/* The picture alone takes the zoom; the subtitles and controls stay where they are. */}
      <Box
        data-video-picture
        className='mrx-video-picture'
        style={{
          transform: `translate3d(${zoom.x}px, ${zoom.y}px, 0) scale(${zoom.scale})`,
          transition: zoom.transition ?? 'none',
          willChange: zoom.scale > 1 ? 'transform' : undefined,
        }}
      >
        <video
          {...attributes}
          ref={attachVideo}
          playsInline
          // The browser's menu offers to show its own controls, which would draw a second bar under ours.
          onContextMenu={(event) => event.preventDefault()}
          style={{ display: 'block', width: '100%', height: '100%', objectFit: 'contain' }}
        >
          {children}
        </video>
        {pictureOverlay}
      </Box>

      {subtitles?.on && (
        <SubtitleLine
          videoRef={videoElRef}
          line={subtitles.line}
          playing={transport.playing}
          position={position}
          style={{
            left: picture.left + picture.width / 2,
            bottom: subtitlesAt,
            maxWidth: picture.width * 0.9,
            fontSize: subtitlePx,
          }}
        />
      )}

      {top && (
        <Box
          data-video-controls
          className='mrx-video-top'
          data-hidden={controls && !visible && failure === null || undefined}
          onPointerEnter={(event) => {
            if (event.pointerType === 'mouse') setHovered(true);
          }}
          onPointerLeave={() => setHovered(false)}
          onFocus={trackFocus}
          onBlur={trackFocus}
        >
          {top}
        </Box>
      )}

      {failure !== null && (
        <Box className='mrx-video-failure' style={centre}>
          <Text size='sm' c='gray.2'>{failure}</Text>
        </Box>
      )}

      {waiting && !(compact && visible) && (
        <Box className='mrx-video-wait' style={centre}>
          <Loader color='white' size='lg' />
        </Box>
      )}

      {!compact && !playing && failure === null && controls && bigPlay && (
        <ActionIcon
          data-video-controls
          className='mrx-video-big-play'
          variant='filled'
          color='dark'
          size={72}
          radius='xl'
          onMouseDown={keepFocus}
          onClick={toggle}
          aria-label='Play'
          style={centre}
        >
          <TablerIcon name='player-play-filled' size={34} color='white' />
        </ActionIcon>
      )}

      {compact && !tallBar && failure === null && controls && (
        <Group
          data-video-controls
          className='mrx-video-centre'
          data-hidden={!visible || undefined}
          gap='xl'
          wrap='nowrap'
          onMouseDown={keepFocus}
          onFocus={trackFocus}
          onBlur={trackFocus}
          style={centre}
        >
          {starts
            ? (
              <ActionIcon variant='subtle' color='gray' size={48} radius='xl' onClick={() => goChapter('previous')} aria-label='Previous chapter'>
                <TablerIcon name='arrow-bar-to-left' size={28} color='white' />
              </ActionIcon>
            )
            : (
              <ActionIcon variant='subtle' color='gray' size={48} radius='xl' onClick={() => skip(-SKIP_SECONDS)} aria-label={`Back ${SKIP_SECONDS} seconds`}>
                <TablerIcon name='rewind-backward-10' size={28} color='white' />
              </ActionIcon>
            )}
          <ActionIcon variant='filled' color='dark' size={64} radius='xl' onClick={toggle} aria-label={playLabel}>
            {waiting ? <Loader color='white' size='sm' /> : <TablerIcon name={playIcon} size={30} color='white' />}
          </ActionIcon>
          {starts
            ? (
              <ActionIcon variant='subtle' color='gray' size={48} radius='xl' onClick={() => goChapter('next')} disabled={atLastChapter} aria-label='Next chapter'>
                <TablerIcon name='arrow-bar-to-right' size={28} color='white' />
              </ActionIcon>
            )
            : (
              <ActionIcon variant='subtle' color='gray' size={48} radius='xl' onClick={() => skip(SKIP_SECONDS)} aria-label={`Forward ${SKIP_SECONDS} seconds`}>
                <TablerIcon name='rewind-forward-10' size={28} color='white' />
              </ActionIcon>
            )}
        </Group>
      )}

      <Box
        ref={barRef}
        data-video-controls
        className='mrx-video-bar'
        data-placement={placement}
        data-compact={compact || undefined}
        data-hidden={!barShown || undefined}
        inert={unreachable}
        onMouseDown={keepFocus}
        onPointerEnter={(event) => {
          if (event.pointerType === 'mouse') setHovered(true);
        }}
        onPointerLeave={() => setHovered(false)}
        onFocus={trackFocus}
        onBlur={trackFocus}
        // Moved by a transform from the top, below or over the picture's bottom edge alike, so a
        // zoom that changes both where it goes and which side of the edge it sits on glides there.
        style={{
          transform: placement === 'below' ? `translateY(${pictureBottom}px)` : `translateY(calc(${pictureBottom}px - 100%))`,
          transition: zoom.transition ? `opacity var(--mrx-dur-base) var(--mrx-ease), ${zoom.transition}` : undefined,
        }}
      >
        {aboveTimeline?.(player)}
        <Box ref={scrubberRef} style={{ position: 'relative' }}>
          {overTimeline?.(player)}
          <Scrubber
            transport={transport}
            chapters={starts}
            valueText={starts ? `${formatClock(position) || '0:00'}, ${chapterLabel(starts, position).toLowerCase()}` : undefined}
            onPoint={onPoint}
            className='mrx-video-scrubber'
          >
            {segmented && starts
              ? chapterSegments(starts, duration).map(({ start, end }, i) => (
                <div key={i} data-chapter={i + 1} className='mrx-video-segment' style={{ left: `${start * 100}%`, width: `${(end - start) * 100}%` }}>
                  <div
                    className='mrx-video-played'
                    style={{ transform: `scaleX(clamp(0, calc((var(--progress, 0) - ${start}) / ${end - start}), 1))` }}
                  />
                </div>
              ))
              : (
                <div className='mrx-video-track'>
                  <div className='mrx-video-played' style={{ transform: 'scaleX(var(--progress, 0))' }} />
                  {starts && duration > 0 && starts.slice(1).map((start) => <div key={start} className='mrx-video-tick' style={{ left: `${(start / duration) * 100}%` }} />)}
                </div>
              )}
            <div className='mrx-video-thumb' />
          </Scrubber>
          {pointed && (
            <TimelinePreview
              storyboard={storyboard}
              chapter={starts ? chapterIndex(starts, pointed.seconds) + 1 : undefined}
              pointed={pointed}
              width={scrubberRef.current?.clientWidth ?? 0}
              longest={compact ? PREVIEW_PX.compact : PREVIEW_PX.desktop}
            />
          )}
        </Box>

        <Group gap={compact ? 4 : 2} wrap='nowrap'>
          {!compact && (
            <>
              <Tooltip label={`${playLabel} (Space)`} withArrow>
                <ActionIcon variant='subtle' color='gray' size={buttonSize} onClick={toggle} aria-label={playLabel}>
                  <TablerIcon name={playIcon} size={iconSize} color='white' />
                </ActionIcon>
              </Tooltip>
              <Tooltip label={`Back ${SKIP_SECONDS} s (j)`} withArrow>
                <ActionIcon variant='subtle' color='gray' size={buttonSize} onClick={() => skip(-SKIP_SECONDS)} aria-label={`Back ${SKIP_SECONDS} seconds`}>
                  <TablerIcon name='rewind-backward-10' size={iconSize} color='white' />
                </ActionIcon>
              </Tooltip>
              <Tooltip label={`Forward ${SKIP_SECONDS} s (l)`} withArrow>
                <ActionIcon variant='subtle' color='gray' size={buttonSize} onClick={() => skip(SKIP_SECONDS)} aria-label={`Forward ${SKIP_SECONDS} seconds`}>
                  <TablerIcon name='rewind-forward-10' size={iconSize} color='white' />
                </ActionIcon>
              </Tooltip>
              {starts && (
                <>
                  <Tooltip label='Previous chapter (Shift+←)' withArrow>
                    <ActionIcon variant='subtle' color='gray' size={buttonSize} onClick={() => goChapter('previous')} aria-label='Previous chapter'>
                      <TablerIcon name='arrow-bar-to-left' size={iconSize} color='white' />
                    </ActionIcon>
                  </Tooltip>
                  <Tooltip label='Next chapter (Shift+→)' withArrow>
                    <ActionIcon variant='subtle' color='gray' size={buttonSize} onClick={() => goChapter('next')} disabled={atLastChapter} aria-label='Next chapter'>
                      <TablerIcon name='arrow-bar-to-right' size={iconSize} color='white' />
                    </ActionIcon>
                  </Tooltip>
                </>
              )}
              <Tooltip label={muted ? 'Unmute (m)' : 'Mute (m)'} withArrow>
                <ActionIcon variant='subtle' color='gray' size={buttonSize} onClick={toggleMute} aria-label={muted ? 'Unmute' : 'Mute'} aria-pressed={muted}>
                  <TablerIcon name={volumeIcon(volume, muted)} size={iconSize} color='white' />
                </ActionIcon>
              </Tooltip>
              {canSetVolume && <VolumeSlider volume={volume} muted={muted} onChange={changeVolume} />}
            </>
          )}
          {compact && tallBar && (
            <ActionIcon variant='subtle' color='gray' size={buttonSize} onClick={toggle} aria-label={playLabel}>
              <TablerIcon name={playIcon} size={iconSize} color='white' />
            </ActionIcon>
          )}
          {
            /* Monospace and tabular figures, so the digits do not jitter as it counts. */
          }
          <Text size='sm' c='gray.3' ff='monospace' px={compact ? 4 : 6} style={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
            {formatClock(position) || '0:00'} / {formatClock(duration) || '—'}
          </Text>
          {starts && !compact && (
            <Text size='sm' c='gray.4' style={{ whiteSpace: 'nowrap' }}>
              {chapterLabel(starts, position)}
            </Text>
          )}
          <Box style={{ flex: 1 }} />
          {buttons?.(player)}
          {subtitles?.toggle && subtitles.label !== undefined && (
            <Tooltip label={`Subtitles: ${subtitles.label} (c)`} withArrow>
              <ActionIcon
                variant='subtle'
                color='gray'
                size={buttonSize}
                onClick={subtitles.toggle}
                aria-label={`Subtitles: ${subtitles.label}`}
                aria-pressed={subtitles.on}
              >
                <TablerIcon name={subtitles.on ? 'badge-cc-filled' : 'badge-cc'} size={iconSize} color='white' />
              </ActionIcon>
            </Tooltip>
          )}
          {compact
            ? (pip.supported || menuItems) && (
              <PlayerMenu
                onChange={setMenuOpen}
                target={
                  <ActionIcon variant='subtle' color='gray' size={buttonSize} aria-label='More'>
                    <TablerIcon name='dots-vertical' size={iconSize} color='white' />
                  </ActionIcon>
                }
              >
                {pip.supported && (
                  <Menu.Item leftSection={<TablerIcon name={pip.active ? 'picture-in-picture-off' : 'picture-in-picture'} size={18} />} disabled={!ready} onClick={pip.toggle}>
                    {pip.active ? 'Leave picture-in-picture' : 'Picture-in-picture'}
                  </Menu.Item>
                )}
                {menuItems}
              </PlayerMenu>
            )
            : pip.supported && (
              <Tooltip label={pip.active ? 'Leave picture-in-picture (p)' : 'Picture-in-picture (p)'} withArrow>
                <ActionIcon
                  variant='subtle'
                  color='gray'
                  size={buttonSize}
                  onClick={pip.toggle}
                  disabled={!ready}
                  aria-label='Picture-in-picture'
                  aria-pressed={pip.active}
                >
                  <TablerIcon name={pip.active ? 'picture-in-picture-off' : 'picture-in-picture'} size={iconSize} color='white' />
                </ActionIcon>
              </Tooltip>
            )}
          {(!compact || exitsFullscreen || wholePage) && (document.fullscreenEnabled || nativeFullscreenOnly) && (
            <Tooltip label={exitsFullscreen ? 'Exit fullscreen' : 'Fullscreen'} withArrow>
              <ActionIcon
                variant='subtle'
                color='gray'
                size={buttonSize}
                onClick={() =>
                  fullscreen || !inFullscreen ? toggleFullscreen() : void document.exitFullscreen().catch(() =>
                    undefined
                  )}
                disabled={nativeFullscreenOnly && !ready}
                aria-label={exitsFullscreen ? 'Exit fullscreen' : 'Fullscreen'}
              >
                <TablerIcon name={exitsFullscreen ? 'minimize' : 'maximize'} size={iconSize} color='white' />
              </ActionIcon>
            </Tooltip>
          )}
        </Group>
      </Box>
      {overlay}
    </Box>
  );
}

/** The line that shows, looked for more often than the playhead is told of: a quarter of a second late reads as out of step. */
function SubtitleLine({ videoRef, line, playing, position, style }: {
  videoRef: RefObject<HTMLVideoElement | null>;
  line: (seconds: number) => ReactNode;
  playing: boolean;
  position: number;
  style: CSSProperties;
}) {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(() => setTick((tick) => tick + 1), SUBTITLE_MS);
    return () => clearInterval(timer);
  }, [playing]);
  const shown = line(playing ? videoRef.current?.currentTime ?? position : position);
  return shown
    ? (
      <Box data-video-subtitles aria-hidden className='mrx-video-subtitles' style={style}>
        <span>{shown}</span>
      </Box>
    )
    : null;
}

/**
 * A phone's menu of what does not fit the bar, opening upward from it, its items sized for a thumb.
 *
 * Kept inside the bar rather than in a portal, so it is part of the controls: a click in it is not
 * a click on the picture, and the swipe and tap handling leave it alone. The keys pressed in it stay
 * there — Escape closes the menu, not the page, and the arrows move through the items.
 */
function PlayerMenu({ onChange, target, children }: {
  onChange: (opened: boolean) => void;
  target: ReactNode;
  children: ReactNode;
}) {
  return (
    <Menu
      position='top-end'
      shadow='md'
      withinPortal={false}
      onChange={onChange}
      styles={{ item: { fontSize: 'var(--mantine-font-size-md)', padding: '12px 16px' } }}
    >
      <Menu.Target>{target}</Menu.Target>
      <Menu.Dropdown onKeyDown={(event: ReactKeyboardEvent) => event.stopPropagation()}>{children}</Menu.Dropdown>
    </Menu>
  );
}

/**
 * What is under the pointer on the timeline: the frame from the storyboard when the video has one,
 * and the time. Held inside the timeline's width, above it.
 */
function TimelinePreview({ storyboard, chapter, pointed, width, longest }: {
  storyboard?: StoryboardSheet & { url: string };
  /** The chapter under the pointer, counted from 1, when the video has chapters. */
  chapter?: number;
  pointed: { seconds: number; x: number };
  width: number;
  longest: number;
}) {
  const size = storyboard ? previewSize(storyboard, longest) : null;
  // Room for the label on one line, which a portrait frame is too narrow to give.
  const boxWidth = Math.max(size?.width ?? 0, chapter ? 148 : 56);
  return (
    <Box aria-hidden className='mrx-video-preview' style={{ left: previewLeft(pointed.x, boxWidth, width), width: boxWidth }}>
      {storyboard && size && (
        <Box
          className='mrx-video-preview-frame'
          style={{ width: size.width, height: size.height, ...tileBackground(storyboard.url, storyboard, pointed.seconds, size.scale) }}
        />
      )}
      <span className='mrx-video-preview-time'>
        {formatClock(pointed.seconds) || '0:00'}
        {chapter ? ` · Chapter ${chapter}` : ''}
      </span>
    </Box>
  );
}
