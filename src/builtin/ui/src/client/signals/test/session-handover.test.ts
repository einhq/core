import { assertEquals, assertRejects } from '@std/assert';
import { checkSession, joinSignInElsewhere } from '../session-check.ts';
import { exchangeHandover, handoverUnderWay } from '../session-handover.ts';
import { handoversElsewhereOver, sayHandoverUnderWay } from '../sign-in-channel.ts';
import { currentUser } from '../user.ts';

const TOKEN = 'B'.repeat(22);

/** How long another tab has to say it is taking a handover, in these tests. */
const ANSWER_MS = 100;

/** Held open for the whole file: Deno cannot post on a channel opened just after the last one closed. */
const heldOpen = new BroadcastChannel('held-open');
Deno.test.afterAll(() => heldOpen.close());

/** A server that gives `answers` in turn, each after `tookMs`, the last one ever after; `undefined` is a network error. */
const fakeServer = (answers: (number | undefined)[], tookMs = 0) => {
  const bodies: unknown[] = [];
  let clock = 0;
  const io = {
    fetch: (_url: string, init: RequestInit) => {
      clock += tookMs;
      bodies.push(JSON.parse(String(init.body)));
      const status = answers[Math.min(bodies.length, answers.length) - 1];
      return status === undefined ? Promise.reject(new TypeError('Failed to fetch')) : Promise.resolve(new Response(status === 204 ? null : 'text', { status }));
    },
    sleep: (ms: number) => {
      clock += ms;
      return Promise.resolve();
    },
    now: () => clock,
  };
  return { io, bodies, clock: () => clock };
};

Deno.test('a handover the server fails or that does not reach it is asked for again with the same token', async () => {
  const server = fakeServer([500, undefined, 502, 204, 204]);
  assertEquals(await exchangeHandover(TOKEN, { io: server.io }), true);
  assertEquals(server.bodies, Array(5).fill({ handover: TOKEN }));
});

Deno.test('a handover taken is asked for once more, which only a refusal makes a failure', async () => {
  for (const [again, taken] of [[204, true], [500, true], [undefined, true], [403, false]] as const) {
    const server = fakeServer([204, again]);
    assertEquals(await exchangeHandover(TOKEN, { io: server.io }), taken);
    assertEquals([server.bodies.length, server.clock()], [2, 0]);
  }
});

Deno.test('a refused handover is not asked for again', async () => {
  const server = fakeServer([403, 204]);
  assertEquals(await exchangeHandover(TOKEN, { io: server.io }), false);
  assertEquals(server.bodies.length, 1);
  assertEquals(server.clock(), 0);
});

Deno.test("a handover that keeps failing is given up within the token's minute", async () => {
  const failing = fakeServer([500]);
  assertEquals(await exchangeHandover(TOKEN, { io: failing.io }), false);
  assertEquals(failing.clock() < 30_000, true);
  await assertRejects(() => exchangeHandover(TOKEN, { io: fakeServer([undefined]).io }), TypeError);
  assertEquals(handoverUnderWay(), false);

  for (const answer of [500, undefined]) {
    const slow = fakeServer([answer], 12_000);
    await exchangeHandover(TOKEN, { io: slow.io }).catch(() => {});
    assertEquals([slow.bodies.length, slow.clock() < 60_000], [2, true]);
  }
});

Deno.test('a handover asked for without a retry is asked for once', async () => {
  for (const status of [500, 204]) {
    const server = fakeServer([status, 204]);
    assertEquals(await exchangeHandover(TOKEN, { retry: false, io: server.io }), status === 204);
    assertEquals(server.bodies.length, 1);
  }
});

/** Someone signed in on a page whose `GET /__session` is answered by `answer`; hands `run` the addresses the page was loaded again at. */
const signedInPage = async (answer: () => Promise<Response>, run: (replaced: string[]) => Promise<void>) => {
  const replaced: string[] = [];
  const realFetch = globalThis.fetch;
  const realLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { pathname: '/', search: '', hash: '', replace: (url: string) => replaced.push(url), reload: () => replaced.push('reload') },
  });
  globalThis.fetch = answer;
  currentUser.value = { username: 'anna' } as typeof currentUser.value;
  try {
    await run(replaced);
  } finally {
    currentUser.value = null;
    globalThis.fetch = realFetch;
    if (realLocation) Object.defineProperty(globalThis, 'location', realLocation);
    else delete (globalThis as { location?: unknown }).location;
  }
};

const session = (signedIn: boolean) => new Response(null, { status: signedIn ? 204 : 401 });

Deno.test('while a handover is under way, a cookie that signs in nothing does not send the page to sign in', async () => {
  let checks = 0;
  let answerCheck = (_: Response) => {};
  const held = () => {
    checks++;
    return checks === 1 ? new Promise<Response>((resolve) => answerCheck = resolve) : Promise.resolve(session(false));
  };
  await signedInPage(held, async (replaced) => {
    const server = fakeServer([500, 204]);
    const askedBefore = checkSession(true, { answerMs: ANSWER_MS, socketUser: () => Promise.resolve('anna') });
    const taken = exchangeHandover(TOKEN, {
      io: {
        ...server.io,
        sleep: async () => {
          answerCheck(session(false));
          await askedBefore;
          await checkSession(true, { answerMs: ANSWER_MS, socketUser: () => Promise.resolve('anna') });
        },
      },
    });
    assertEquals(await taken, true);
    assertEquals([checks, replaced], [1, []]);

    await checkSession(true, { answerMs: ANSWER_MS, socketUser: () => Promise.resolve('anna') });
    assertEquals([checks, replaced.length], [3, 1]);
  });
});

Deno.test('a page waits for the handover another tab is taking, and stays when the new cookie signs it in', async () => {
  for (const taken of [true, false]) {
    let over = false;
    let checks = 0;
    const answer = () => {
      checks++;
      return Promise.resolve(session(over && taken));
    };
    await signedInPage(answer, async (replaced) => {
      const stop = sayHandoverUnderWay();
      const checked = checkSession(true, { answerMs: ANSWER_MS, socketUser: () => Promise.resolve('anna') });
      await new Promise((resolve) => setTimeout(resolve, 4 * ANSWER_MS));
      assertEquals([checks, replaced], [1, []]);
      over = true;
      stop();
      await checked;
      assertEquals([checks, replaced.length], [2, taken ? 0 : 1]);
    });
  }
});

Deno.test('a page whose socket opened as the guest during a handover loads again once the new cookie signs it in', async () => {
  let checks = 0;
  await signedInPage(() => Promise.resolve(session(++checks > 1)), async (replaced) => {
    await checkSession(true, { answerMs: ANSWER_MS, socketUser: () => Promise.resolve('guest') });
    assertEquals([checks, replaced], [2, ['reload']]);
  });
});

Deno.test('a page loaded as the guest during a handover loads again once it is taken, and only then', async () => {
  for (const [elsewhere, taken] of [[true, true], [true, false], [false, true]]) {
    let checks = 0;
    await signedInPage(() => Promise.resolve((checks++, session(taken))), async (replaced) => {
      currentUser.value = null;
      const stop = elsewhere ? sayHandoverUnderWay() : () => {};
      const joined = joinSignInElsewhere(ANSWER_MS);
      await new Promise((resolve) => setTimeout(resolve, 3 * ANSWER_MS));
      assertEquals([checks, replaced], [0, []]);
      stop();
      await joined;
      assertEquals([checks, replaced], [elsewhere ? 1 : 0, elsewhere && taken ? ['reload'] : []]);
    });
  }
});

Deno.test('a handover that begins after a tab asked is waited for', async () => {
  let over = false;
  const waited = handoversElsewhereOver(2 * ANSWER_MS).then(() => void (over = true));
  await new Promise((resolve) => setTimeout(resolve, ANSWER_MS));
  const stop = sayHandoverUnderWay();
  await new Promise((resolve) => setTimeout(resolve, 2 * ANSWER_MS));
  assertEquals(over, false);
  stop();
  await waited;
});

Deno.test('a handover is said to be under way for as long as it is retried', async () => {
  const heard: boolean[] = [];
  const server = fakeServer([500, 500, 204]);
  let over = false;
  let waited: Promise<void> | undefined;
  await exchangeHandover(TOKEN, {
    io: {
      ...server.io,
      sleep: async () => {
        waited ??= handoversElsewhereOver(ANSWER_MS).then(() => void (over = true));
        await new Promise((resolve) => setTimeout(resolve, 3 * ANSWER_MS));
        heard.push(over);
      },
    },
  });
  assertEquals(heard, [false, false]);
  await waited;
});
