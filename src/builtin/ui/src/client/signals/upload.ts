import { computed, type ReadonlySignal, signal } from '@preact/signals-react';
import { fromEvent } from 'file-selector';
import { shq } from '../lib/shquote.ts';
import { giveUp, sendInPieces, type TusAnswer, type TusHeld, type TusIo } from '../lib/tus-upload.ts';
import {
  createUploadQueue,
  NO_UPLOADS,
  type UploadCounts,
  type UploadFailure,
  type UploadInFlight,
  type UploadOptions,
  type UploadPause,
  type UploadTarget,
  type UploadTargetSummary,
  type UploadWaiting,
} from '../lib/upload-queue.ts';
import { execCommand } from './shell-client.ts';

/** The counts are shown at most this often, however fast the files go. */
const PUBLISH_MS = 250;

const summary = signal<UploadCounts>(NO_UPLOADS);
const summaryByTarget = signal<Readonly<Record<string, UploadTargetSummary>>>({});
const inFlight = signal<readonly UploadInFlight[]>([]);
const failures = signal<readonly UploadFailure[]>([]);
const batchDone = signal<{ dirs: string[]; at: number } | null>(null);
const reading = signal(0);
const paused = signal<UploadPause | null>(null);

/** Every file queued since the last `clearFinished`, counted by where it stands. */
export const uploadSummary: ReadonlySignal<UploadCounts> = summary;

/**
 * The same counts by target directory, as `addToQueue` was given it (or a target function
 * answered it), with what to call it. A staging category's uploads are the targets under its
 * directory (`uploadsUnder`).
 */
export const uploadSummaryByTarget: ReadonlySignal<Readonly<Record<string, UploadTargetSummary>>> = summaryByTarget;

/** The files being sent, at most four. */
export const uploadActive: ReadonlySignal<readonly UploadInFlight[]> = inFlight;

/**
 * The files waiting to be sent, from the `start`th to before the `end`th in the order they go;
 * `uploadSummary`'s `queued` says how many there are. Not a signal: read it again when
 * `uploadSummary` changes.
 */
export const uploadWaiting = (start: number, end: number): UploadWaiting[] => queue.waiting(start, end);

/** The last 200 files that did not make it, oldest first. */
export const uploadFailures: ReadonlySignal<readonly UploadFailure[]> = failures;

/** Set while the uploads are paused. */
export const uploadPaused: ReadonlySignal<UploadPause | null> = paused;

/** Files are queued or being sent, or were when the uploads were paused. */
export const isUploading = computed(() => summary.value.queued + summary.value.active > 0);

/**
 * Drops whose files are still being read, before any of them is queued. A dropped folder is walked
 * first, which for thousands of files takes a while.
 */
export const uploadReading: ReadonlySignal<number> = reading;

/**
 * A `Dropzone`'s `getFilesFromEvent`: what it reads files with by default (file-selector's
 * `fromEvent`), with a drop (React's event or the DOM's) counted in `uploadReading` while its files
 * are read.
 */
export function readDroppedFiles(event: { type?: string } | FileSystemFileHandle[]): Promise<Array<File | DataTransferItem>> {
  if (Array.isArray(event) || event.type !== 'drop') return fromEvent(event);
  reading.value++;
  return fromEvent(event).finally(() => reading.value--);
}

/**
 * Set once the queue drains, naming every target directory that took a file — the directory
 * `addToQueue` was given, not the folders a kept folder tree made under it.
 *
 * A page showing one of them reloads itself from this. Per batch rather than per
 * file: dropping fifty pictures on an album is one thing that happened to it,
 * not fifty, and reloading the grid under each arrival would make the drop
 * unusable. Uploads still land asynchronously — the media pipeline has to read
 * a file's date before the timeline can place it — so a reload is a nudge, not
 * a guarantee that the pictures are already there.
 */
export const uploadBatchDone: ReadonlySignal<{ dirs: string[]; at: number } | null> = batchDone;

/** One request of an upload in pieces, by XHR, which tells how much of a body has gone. */
const request: TusIo['request'] = (method, url, headers, body, progress, signal) =>
  new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    signal.addEventListener('abort', abort, { once: true });
    const settle = () => signal.removeEventListener('abort', abort);
    if (progress) xhr.upload.onprogress = (event) => progress(event.loaded);
    const answer = (status: number): TusAnswer => ({ status, header: (name) => xhr.getResponseHeader(name), text: status === 0 ? '' : xhr.responseText });
    xhr.onload = () => {
      settle();
      resolve(answer(xhr.status));
    };
    xhr.onerror = () => {
      settle();
      resolve(answer(0));
    };
    xhr.onabort = () => {
      settle();
      reject(new DOMException('upload cancelled', 'AbortError'));
    };
    xhr.open(method, url);
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    xhr.send(body ?? null);
  });

const sleep: TusIo['sleep'] = (ms, signal) =>
  new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new DOMException('upload cancelled', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });

/**
 * Send `file` into `dir` in pieces that resume across a dropped connection, never replacing a
 * file; answers the path it was stored at.
 */
const send = (file: File, dir: string, progress: (sent: number) => void, abort: AbortSignal, held: TusHeld): Promise<string> =>
  sendInPieces({ request, sleep }, file, dir, progress, abort, held);

let timer: ReturnType<typeof setTimeout> | undefined;
let shownAt = 0;

const publish = () => {
  if (timer !== undefined) clearTimeout(timer);
  timer = undefined;
  shownAt = Date.now();
  summary.value = queue.summary();
  summaryByTarget.value = queue.byTarget();
  inFlight.value = queue.active();
  failures.value = queue.failures();
  paused.value = queue.paused();
};

const queue = createUploadQueue<File>({
  send,
  giveUp: (held) => giveUp({ request, sleep }, held),
  mkdir: (dirs) => execCommand(`mkdir -p ${dirs.map(shq).join(' ')}`).then(() => {}),
  changed: () => {
    if (timer === undefined) timer = setTimeout(publish, Math.max(0, shownAt + PUBLISH_MS - Date.now()));
  },
  drained: (roots) => {
    publish();
    if (roots.length > 0) batchDone.value = { dirs: roots, at: Date.now() };
  },
});

/**
 * Queue `files` into `target`, which the queue makes (`mkdir -p`) with the folders it needs under
 * it before the first file goes in. A name already taken in a directory is never replaced: the
 * file is stored under a numbered name beside it.
 */
export function addToQueue(files: File[], target: UploadTarget, options?: UploadOptions): void {
  queue.add(files, target, options);
  // Shown at once rather than at the next tick of the counts: someone just dropped or picked these.
  publish();
}

/** Stop sending, keeping what the server has of each file, until `resumeUploads`. */
export const pauseUploads = (): void => {
  queue.pause();
  publish();
};

/** Go on where `pauseUploads` stopped. */
export const resumeUploads = (): void => {
  queue.resume();
  publish();
};

/** Stop uploading: the files being sent are aborted and the queued ones dropped. */
export const cancelUploads = (): void => queue.cancel();

/** Queue every failed file again, to go on from what the server has of it. */
export const retryFailed = (): void => queue.retry();

/** Forget the files that are done or failed. */
export const clearFinished = (): void => queue.clear();
