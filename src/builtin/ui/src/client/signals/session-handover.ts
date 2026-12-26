import { sayHandoverUnderWay } from './sign-in-channel.ts';

/** How long to wait before each new try. */
const RETRY_DELAYS_MS = [300, 700, 1500, 3000, 4000];
/** No new try starts later than this after the first, however slow each was: well within the minute a handover token lasts. */
const TRY_FOR_MS = 15_000;
/** How long a handover already taken waits for the answer to its last request. */
const SETTLE_FOR_MS = 5_000;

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

let underWay = 0;

/** Whether this tab is taking a handover: until it is, the browser's cookie signs in nothing, which says nothing of the session. */
export const handoverUnderWay = (): boolean => underWay > 0;

/**
 * Exchange a session's handover token for the cookie of its new secret (`POST /__session`), and
 * answer whether it was taken. A server that fails or cannot be reached leaves the token unspent, so
 * it is asked again for a few seconds; a refusal is final. Once taken it is asked for once more: a page
 * another tab loaded meanwhile may have replaced the new cookie just after it came, and the answer
 * writes it again, or refuses when the browser has another sign-in by now. Without `retry` it is
 * asked once. The browser's other tabs are told meanwhile (`sayHandoverUnderWay`). Rejects when the last
 * try reached no server.
 */
export async function exchangeHandover(handover: string, { retry = true, io = browserIo }: { retry?: boolean; io?: HandoverIo } = {}): Promise<boolean> {
  const ask = async (signal?: AbortSignal): Promise<number> => {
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
  };

  // The token is spent by now, so an answer that fails or does not come says nothing of the sign-in
  const settled = async (): Promise<boolean> => {
    const status = await ask(AbortSignal.timeout(SETTLE_FOR_MS)).catch(() => undefined);
    return status === undefined || status < 300 || status >= 500;
  };

  const stopSaying = sayHandoverUnderWay();
  underWay++;
  try {
    const lastStart = io.now() + TRY_FOR_MS;
    for (const delay of retry ? RETRY_DELAYS_MS : []) {
      const status = await ask().catch((error: unknown) => {
        if (io.now() + delay > lastStart) throw error;
        return undefined;
      });
      if (status !== undefined && (status < 500 || io.now() + delay > lastStart)) return status < 300 && await settled();
      await io.sleep(delay);
    }
    return await ask() < 300 && (!retry || await settled());
  } finally {
    underWay--;
    stopSaying();
  }
}
