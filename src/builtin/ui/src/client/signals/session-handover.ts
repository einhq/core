import { sayHandoverUnderWay } from './sign-in-channel.ts';

/** How long to wait before each new try. */
const RETRY_DELAYS_MS = [300, 700, 1500, 3000, 4000];
/** No new try starts later than this after the first, however slow each was: well within the minute a handover token lasts. */
const TRY_FOR_MS = 15_000;
/** How long a handover already taken waits for the answer to a further request. */
const SETTLE_FOR_MS = 5_000;
/** The longest a handover waits for the one before it, which leaves it time for its own tries while its token lasts. */
const TURN_WAIT_MS = TRY_FOR_MS + SETTLE_FOR_MS;

/** Where this tab keeps the token of its last handover until its next page has loaded (`takeHandoverAgain`). */
const REMEMBERED_KEY = 'ein.handover';

type HandoverIo = {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
};

const browserIo: HandoverIo = {
  fetch: (url, init) => fetch(url, init),
  sleep: (ms) => new Promise((resolve) => globalThis.setTimeout(resolve, ms)),
  now: () => performance.now(),
};

const remembered = (): string | null => {
  try {
    return sessionStorage.getItem(REMEMBERED_KEY);
  } catch {
    return null;
  }
};

const remember = (handover: string): void => {
  try {
    sessionStorage.setItem(REMEMBERED_KEY, handover);
  } catch {
    // Storage refused: the next page does not ask again.
  }
};

/** Drop the token kept, unless a later handover's took its place. */
const forget = (handover: string): void => {
  if (remembered() === handover) sessionStorage.removeItem(REMEMBERED_KEY);
};

let underWay = 0;
/** Settles when every handover begun so far is over. */
let allOver: Promise<void> = Promise.resolve();

/** Whether this tab is taking a handover: until it is, the browser's cookie signs in nothing, which says nothing of the session. */
export const handoverUnderWay = (): boolean => underWay > 0;

/** Wait until this tab is taking no handover, those begun meanwhile included: `TURN_WAIT_MS` at most, as one may never be answered. */
export async function handoversHereOver(io: Pick<HandoverIo, 'sleep'> = browserIo): Promise<void> {
  if (underWay === 0) return;
  let waited = false;
  const longest = io.sleep(TURN_WAIT_MS).then(() => void (waited = true));
  while (underWay > 0 && !waited) await Promise.race([allOver, longest]);
}

/** Count a handover as under way, here and to the browser's other tabs (`sayHandoverUnderWay`), until what is returned is called. */
function beginHandover(): () => void {
  const stopSaying = sayHandoverUnderWay();
  const { promise, resolve } = Promise.withResolvers<void>();
  underWay++;
  allOver = Promise.all([allOver, promise]).then(() => {});
  return () => {
    underWay--;
    stopSaying();
    resolve();
  };
}

/** Post the token once, and answer the status. */
async function postHandover(io: HandoverIo, handover: string, signal?: AbortSignal): Promise<number> {
  const answer = await io.fetch('/__session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handover }),
    cache: 'no-store',
    signal,
  });
  // The cookie came with the headers: a body that breaks off changes nothing
  await answer.body?.cancel().catch(() => {});
  return answer.status;
}

/** Post a token most likely spent by now, for its cookie once more; what comes of it says nothing of the sign-in. */
const postAgain = async (io: HandoverIo, handover: string): Promise<void> => void await postHandover(io, handover, AbortSignal.timeout(SETTLE_FOR_MS)).catch(() => {});

/**
 * Exchange a session's handover token for the cookie of its new secret (`POST /__session`), and
 * answer whether it was taken. A server that fails or cannot be reached leaves the token unspent, so
 * it is asked again for a few seconds; a refusal is final. Rejects when the last try reached no server.
 *
 * A page another tab loaded meanwhile may replace the new cookie just after it came. So the token is
 * posted once more as soon as it is taken, and again by the page this tab loads next
 * (`takeHandoverAgain`). The handovers of a tab are taken one after the other, so that the last one's
 * cookie comes last.
 *
 * `brief`, for a sign-out, waits for no other, asks at most twice, and not again once taken: a second
 * try after a lost answer is refused, and tells the server that the browser still has the old cookie.
 */
export async function exchangeHandover(handover: string, { brief = false, io = browserIo }: { brief?: boolean; io?: HandoverIo } = {}): Promise<boolean> {
  const before = underWay > 0 && !brief ? allOver : undefined;
  const over = beginHandover();
  if (!brief) remember(handover);
  let taken = false;
  try {
    if (before) await Promise.race([before, io.sleep(TURN_WAIT_MS)]);
    taken = await askUntilAnswered(io, handover, brief ? RETRY_DELAYS_MS.slice(0, 1) : RETRY_DELAYS_MS) < 300;
    if (taken && !brief) await postAgain(io, handover);
    return taken;
  } finally {
    if (!taken) forget(handover);
    over();
  }
}

/** Post the token until the server neither fails nor is out of reach, waiting `delays` between the tries, and answer the last status. */
async function askUntilAnswered(io: HandoverIo, handover: string, delays: number[]): Promise<number> {
  const lastStart = io.now() + TRY_FOR_MS;
  for (const delay of delays) {
    const status = await postHandover(io, handover).catch((error: unknown) => {
      if (io.now() + delay > lastStart) throw error;
      return undefined;
    });
    if (status !== undefined && (status < 500 || io.now() + delay > lastStart)) return status;
    await io.sleep(delay);
  }
  return await postHandover(io, handover);
}

/**
 * Post the token of the handover this tab took before it loaded this page once more, if there was
 * one: a document asked for before it was taken may have been answered since and have replaced the
 * new cookie. Asked before the page's socket opens, which then opens with the right cookie.
 */
export async function takeHandoverAgain(io: HandoverIo = browserIo): Promise<void> {
  const handover = remembered();
  if (!handover) return;
  forget(handover);
  const over = beginHandover();
  try {
    await postAgain(io, handover);
  } finally {
    over();
  }
}
