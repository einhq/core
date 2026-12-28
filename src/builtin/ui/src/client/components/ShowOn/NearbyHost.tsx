import { ActionIcon, Box, Button, Divider, Group, Image, Loader, Paper, Select, Slider, Stack, Switch, Text, Tooltip } from '@mantine/core';
import { useSignals } from '@preact/signals-react/runtime';
import type { ScreenKey, ScreenState, StreamedOption } from '@ein/api';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  castInstead,
  chooseNearbyOption,
  chooseScreen,
  closeNearby,
  nearbyCaptions,
  nearbyCast,
  nearbyChoices,
  nearbyDialog,
  nearbyPageState,
  nearbyPlayback,
  nearbyScreen,
  nearbyStream,
  nextNearby,
  pauseNearby,
  playNearby,
  pressNearby,
  readNearbyChoices,
  seekNearby,
  seekNearbyTo,
  setNearbyCaptions,
  type ShowOnTarget,
  startNearby,
  stopScreen,
  tellNearbyPage,
} from '../../signals/show-on.ts';
import { gridUrl, thumbnailUrl } from '../../lib/derivatives.ts';
import { userConfig } from '../../signals/config.ts';
import { fileUrl } from '../../lib/file-url.ts';
import { TablerIcon } from '../Icon/TablerIcon.tsx';
import { HatField } from '../EntityDetail/HatField.tsx';
import { Dialog } from '../Surface/Dialog.tsx';
import { OVER_DIALOGS_Z } from '../Surface/over-dialogs.ts';
import { ShowAsSelect } from './ShowAsSelect.tsx';

/** A time in seconds as m:ss, or h:mm:ss from an hour. */
const clock = (seconds: number): string => {
  const whole = Math.max(0, Math.floor(seconds));
  const [h, m, s] = [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60];
  const ss = String(s).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
};

function Control({ label, icon, onClick, size = 'xl' }: { label: string; icon: string; onClick: () => void; size?: string }) {
  return (
    <Tooltip label={label}>
      <ActionIcon variant='default' size={size} radius='xl' aria-label={label} onClick={onClick}>
        <TablerIcon name={icon} size={size === 'xl' ? 22 : 18} />
      </ActionIcon>
    </Tooltip>
  );
}

/** How often the dialog asks a page on the screen what it shows. */
const PAGE_STATE_MS = 1000;

/**
 * What the page on the screen says it shows, asked every second while `stream` is set; `null` until
 * it says. The function asks again at once, as after a key is pressed.
 */
function usePageState(stream: string | undefined): [ScreenState | null, () => void] {
  const [state, setState] = useState<ScreenState | null>(null);
  const again = useRef(() => {});
  useEffect(() => {
    setState(null);
    if (!stream) return;
    let live = true;
    const read = () => void nearbyPageState().then((found) => live && setState(found)).catch(() => {});
    again.current = read;
    read();
    const timer = setInterval(read, PAGE_STATE_MS);
    return () => {
      live = false;
      again.current = () => {};
      clearInterval(timer);
    };
  }, [stream]);
  return [state, () => again.current()];
}

/**
 * Where what plays is, to move it: a slider of its length, which holds where it is dragged to until
 * the screen has moved.
 */
function Timeline({ time, duration, seek }: { time: number; duration: number; seek: (seconds: number) => void }) {
  const [dragged, setDragged] = useState<number | null>(null);
  const dragging = useRef(false);
  const at = dragged ?? Math.min(time, duration);
  // The screen's next word on where it is ends what was dragged, unless a drag goes on.
  useEffect(() => {
    if (!dragging.current) setDragged(null);
  }, [time]);
  return (
    <Stack gap={4}>
      <Slider
        min={0}
        max={duration || 1}
        step={1}
        value={at}
        label={clock}
        onChange={(seconds) => {
          dragging.current = true;
          setDragged(seconds);
        }}
        onChangeEnd={(seconds) => {
          dragging.current = false;
          seek(seconds);
        }}
        aria-label='Where in the video'
      />
      <Group justify='space-between'>
        <Text size='sm' c='dimmed'>{clock(at)}</Text>
        <Text size='sm' c='dimmed'>{clock(duration)}</Text>
      </Group>
    </Stack>
  );
}

/** Where a page's video or recording is, to move it: its timeline and back and forward 10 seconds, which tell the page to seek. */
function PageMedia({ media, tell }: { media: NonNullable<ScreenState['media']>; tell: (seconds: number) => void }) {
  const duration = Math.max(media.duration, 0);
  const seek = (seconds: number) => tell(Math.min(Math.max(seconds, 0), duration));
  return (
    <Stack gap={4}>
      <Timeline time={media.time} duration={duration} seek={seek} />
      <Group justify='center' gap='md'>
        <Control label='Back 10 seconds' icon='rewind-backward-10' size='lg' onClick={() => seek(media.time - 10)} />
        <Control label='Forward 10 seconds' icon='rewind-forward-10' size='lg' onClick={() => seek(media.time + 10)} />
      </Group>
    </Stack>
  );
}

/** What a page on the screen says it shows, in a card: the file's picture, unless it is seen above, its name, and where it is in a slideshow. */
function PageShown({ state, pictured }: { state: ScreenState; pictured: boolean }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [state.path]);
  return (
    <Paper withBorder radius='md' p='sm'>
      <Group gap='sm' wrap='nowrap' justify={pictured ? undefined : 'center'}>
        {state.path && pictured && !failed && (
          <Image
            src={thumbnailUrl(state.path, true)}
            w={64}
            h={64}
            radius='sm'
            fit='cover'
            alt=''
            style={{ flexShrink: 0 }}
            onError={() => setFailed(true)}
          />
        )}
        <Stack gap={2} style={{ minWidth: 0 }} align={pictured ? undefined : 'center'}>
          {state.title && <Text truncate='end' maw='100%'>{state.title}</Text>}
          {state.position && <Text size='sm' c='dimmed'>{state.position}</Text>}
        </Stack>
      </Group>
    </Paper>
  );
}

/** What may be chosen of what the screen plays: each thing with more than one option. */
function Choices() {
  useSignals();
  const [chosen, setChosen] = useState<{ label: string; value: string } | null>(null);
  useEffect(() => {
    // Not knowing what there is to choose is no reason not to control the rest.
    readNearbyChoices().catch(() => {});
  }, []);
  const choose = async (label: string, option: StreamedOption) => {
    setChosen({ label, value: option.value });
    try {
      await chooseNearbyOption(option);
    } finally {
      setChosen(null);
    }
  };
  return nearbyChoices.value.filter(({ options }) => options.length > 1).map(({ label, value, options }) => (
    <Select
      key={label}
      label={label}
      data={options.map((option) => ({ value: option.value, label: option.label }))}
      value={chosen?.label === label ? chosen.value : value}
      allowDeselect={false}
      // How each option is made says what else is chosen, so one is chosen at a time.
      disabled={chosen !== null}
      onChange={(next) => {
        const option = next !== value && options.find((each) => each.value === next);
        if (option) void choose(label, option);
      }}
    />
  ));
}

/** Something of what the screen shows that is on or off. */
function Toggle({ label, on, onChange }: { label: string; on: boolean; onChange: (on: boolean) => void }) {
  return (
    <Switch
      label={label}
      labelPosition='left'
      checked={on}
      onChange={(event) => onChange(event.currentTarget.checked)}
      styles={{ body: { justifyContent: 'space-between' } }}
    />
  );
}

const isSwitch = (key: ScreenKey): key is ScreenKey & { on: boolean } => key.on !== undefined;

/** The pictures to try for `target`, the best first: its own, or the file's; of a page without one, what it shows now. */
const picturesOf = (target: ShowOnTarget, page: boolean, now?: string): string[] => {
  if (target.picture) return [target.picture];
  const path = page ? now : target.made ? undefined : target.path;
  return path ? [gridUrl(path, true), fileUrl(path)] : [];
};

/** What is cast, at the dialog's head: its picture, over the same one blurred that gives its left to the pattern, what it is, its title, which leads back to it, and the line under that. */
function Shown({ target, pictures, link }: { target: ShowOnTarget; pictures: string[]; link?: string }) {
  useSignals();
  const [failed, setFailed] = useState<string[]>([]);
  const picture = pictures.find((each) => !failed.includes(each));
  return (
    <Box className='mrx-nearby'>
      {picture && (
        <Box className='mrx-nearby-backdrop' aria-hidden>
          <img src={picture} alt='' />
          <HatField pattern='mixed' kind={userConfig.value.CFG_USER_HEADER_COVER === 'lines' ? 'cover' : 'wedge'} />
        </Box>
      )}
      {picture
        ? <img key={picture} className='mrx-nearby-picture' src={picture} alt='' onError={() => setFailed((before) => [...before, picture])} />
        : <TablerIcon name='cast' size={44} stroke={1.5} />}
      <Stack gap={4} align='center' maw='100%'>
        {target.kind && <Text className='mrx-nearby-kind'>{target.kind}</Text>}
        <Text size='lg' fw={650} c='white' lh={1.25} lineClamp={3}>
          {link ? <Text component={Link} to={link} inherit c='inherit' onClick={closeNearby}>{target.title}</Text> : target.title}
        </Text>
        {target.subtitle && <Text size='sm' c='gray.3' lineClamp={2}>{target.subtitle}</Text>}
      </Stack>
    </Box>
  );
}

/**
 * What a screen near the browser plays: a recording or video's play and pause, back and forward,
 * a slider of where it is, the next when more follows it, and what may be chosen of it, as its subtitles; for a page, what it says it shows, its keys, which act in the page itself (a
 * slideshow's previous, pause and next), as its live video only shows, and for its video or
 * recording a slider and back and forward 10 seconds; and, below a divider, Stop casting. What is
 * sent is at the dialog's head (`Shown`); `state` is what the page says, and `readState` asks it again.
 */
function Playing({ shown, state, readState }: { shown: ShowOnTarget; state: ScreenState | null; readState: () => void }) {
  useSignals();
  const [problem, setProblem] = useState<string | null>(null);
  const screen = nearbyScreen.value;
  const playback = nearbyPlayback.value;
  if (!screen) return null;
  // A series that went on to its next episode since the dialog was opened from the one before.
  const movedOn = Boolean(shown.made) && shown.title === screen.target.title;
  const timed = !screen.page && Number.isFinite(playback.duration);
  // The page on the screen says its keys as they are now (a held slideshow's Play); else the page
  // the dialog is opened from knows them as this EiN has them, where what the screen was given when
  // it started, kept with it, may be from an older EiN.
  const sent = shown.path === screen.target.path ? shown : screen.target;
  const keys = screen.page && screen.stream ? state?.keys ?? sent.keys ?? [] : [];
  const failed = (error: unknown) => setProblem(error instanceof Error ? error.message : String(error));
  const press = (key: string) => {
    setProblem(null);
    pressNearby(key).then(readState, failed);
  };
  const seek = (seconds: number) => {
    setProblem(null);
    tellNearbyPage({ seek: seconds }).catch(failed);
  };
  return (
    <Stack gap='md'>
      {screen.page && state && (state.title || state.path) && <PageShown state={state} pictured={Boolean(screen.target.picture)} />}
      {screen.page && state?.media && <PageMedia media={state.media} tell={seek} />}
      {screen.page
        ? keys.length > 0 && (
          <Group justify='center' gap='md'>
            {keys.filter((each) => !isSwitch(each)).map((each) => <Control key={each.key} label={each.label} icon={each.icon} onClick={() => press(each.key)} />)}
          </Group>
        )
        : (
          <Group justify='center' gap='md'>
            <Control label='Back 10 seconds' icon='rewind-backward-10' size='lg' onClick={() => seekNearby(-10)} />
            {playback.paused ? <Control label='Play' icon='player-play' onClick={playNearby} /> : <Control label='Pause' icon='player-pause' onClick={pauseNearby} />}
            <Control label='Forward 30 seconds' icon='rewind-forward-30' size='lg' onClick={() => seekNearby(30)} />
            {screen.more && <Control label='Next' icon='player-skip-forward' size='lg' onClick={nextNearby} />}
          </Group>
        )}
      {problem && <Text size='sm' c='red' ta='center'>{problem}</Text>}
      {timed && <Timeline time={playback.time} duration={playback.duration} seek={seekNearbyTo} />}
      {keys.filter(isSwitch).map((each) => <Toggle key={each.key} label={each.label} on={each.on} onChange={() => press(each.key)} />)}
      {screen.captioned && nearbyCast.value && <Toggle label='Subtitles' on={nearbyCaptions.value} onChange={setNearbyCaptions} />}
      {screen.choices && <Choices key={screen.choices} />}
      {shown.path && screen.target.path !== shown.path && !movedOn && (
        <Button
          variant='default'
          leftSection={<TablerIcon name='cast' size={16} />}
          onClick={() => void castInstead(shown)}
        >
          Show “{shown.title}” instead
        </Button>
      )}
      <Divider />
      <Button
        fullWidth
        variant='light'
        color='red'
        leftSection={<TablerIcon name='player-stop' size={16} />}
        onClick={() => {
          stopScreen();
          closeNearby();
        }}
      >
        Stop casting
      </Button>
      <Text size='xs' c='dimmed' ta='center'>It plays on when you close this; the cast icon opens it again.</Text>
    </Stack>
  );
}

/**
 * The dialog of the screen near the browser, mounted at the app root and opened by the cast icon
 * (`openNearby`): the stream being made, then "Choose the screen", which opens the browser's
 * picker from a tap of its own, and what a screen plays, to pause, move in, step through or stop.
 * Before anything is shown, and when it failed, "Show as" chooses whose view goes to the screen.
 */
export function NearbyHost() {
  useSignals();
  const target = nearbyDialog.value;
  const [shown, setShown] = useState<ShowOnTarget | null>(null);
  if (target && target !== shown) setShown(target);
  const playing = nearbyScreen.value;
  const [state, readState] = usePageState(target && playing?.page ? playing.stream : undefined);
  if (!shown) return null;
  const stream = nearbyStream.value?.target.path === shown.path ? nearbyStream.value : null;
  const screen = nearbyScreen.value;
  // What the screen plays, or what it is to be given.
  const [subject, link] = !stream && screen ? [screen.target, screen.link] : [shown, undefined];
  const hero = subject.path
    ? <Shown key={subject.path} target={subject} link={link} pictures={picturesOf(subject, link !== undefined && screen!.page, state?.path)} />
    : undefined;

  return (
    <Dialog opened={target !== null} onClose={closeNearby} title='Casting' icon='cast' hero={hero} size='sm' zIndex={OVER_DIALOGS_Z} floating>
      {stream?.step === 'starting' && (
        <Group gap='sm' wrap='nowrap'>
          <Loader size='sm' />
          <Text>Getting “{shown.title}” ready for the screen. This takes a few seconds.</Text>
        </Group>
      )}
      {stream?.step === 'connecting' && (
        <Group gap='sm' wrap='nowrap'>
          <Loader size='sm' />
          <Text>Handing “{shown.title}” to the screen…</Text>
        </Group>
      )}
      {(stream?.step === 'ready' || stream?.step === 'looking') && (
        <Stack gap='md'>
          <Text>“{shown.title}” is ready. Choose the screen to show it on.</Text>
          {stream.step === 'ready' && stream.problem && <Text size='sm' c='red' style={{ overflowWrap: 'anywhere' }}>{stream.problem}</Text>}
          <Button leftSection={<TablerIcon name='cast' size={18} />} loading={stream.step === 'looking'} onClick={() => void chooseScreen()}>
            Choose the screen
          </Button>
          {stream.step === 'looking' && <Text size='sm' c='dimmed' ta='center'>Looking for screens near you…</Text>}
        </Stack>
      )}
      {stream?.step === 'failed' && (
        <Stack gap='md'>
          <Text c='red' style={{ overflowWrap: 'anywhere' }}>{stream.problem}</Text>
          {!shown.made && <ShowAsSelect />}
          <Button variant='default' leftSection={<TablerIcon name='refresh' size={16} />} onClick={() => void startNearby(shown)}>Try again</Button>
        </Stack>
      )}
      {!stream && screen && <Playing shown={shown} state={state} readState={readState} />}
      {!stream && !screen && (
        <Stack gap='md'>
          {nearbyCast.value && <Text>A screen near you is connected, and plays nothing from here.</Text>}
          {shown.path && !shown.made && <ShowAsSelect />}
          {shown.path && <Button leftSection={<TablerIcon name='cast' size={18} />} onClick={() => void startNearby(shown)}>Show “{shown.title}”</Button>}
          {nearbyCast.value && (
            <Button
              variant='light'
              color='red'
              leftSection={<TablerIcon name='player-stop' size={16} />}
              onClick={() => {
                stopScreen();
                closeNearby();
              }}
            >
              Disconnect
            </Button>
          )}
        </Stack>
      )}
    </Dialog>
  );
}
