import { describe, expect, it, vi } from 'vitest';

import {
  stopwatch,
  prepareJoin,
  stepTimings,
  type Step,
  type JoinSteps,
  type Outcome,
} from './voice-join.js';

/** A clock that moves by hand, and promises that resolve when the test says. */
function fakeClock() {
  let t = 0;
  return { clock: () => t, advance: (ms: number) => (t += ms) };
}

function byHand<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

/** The encryption already prepared, for the tests that aren't about it. */
const withE2ee = {
  e2ee: () => Promise.resolve('keys'),
  releaseE2ee: vi.fn(),
} satisfies Partial<JoinSteps<unknown, unknown, unknown, unknown, string>>;

/** The expected values, typed so that renaming their fields reaches these literals too. */
const outcome = (expected: Outcome<string>) => expected;
const step = (expected: Step) => expected;

describe('prepareJoin', () => {
  it('starts everything at once and to connect only awaits the token, the SDK and the encryption', async () => {
    const { clock, advance } = fakeClock();
    const timings = stopwatch(clock);
    const token = byHand<string>();
    const sdk = byHand<{ open: () => Promise<string> }>();
    const e2ee = byHand<string>();
    const mic = byHand<string>();
    const filter = byHand<string>();
    const started: string[] = [];

    const ready = prepareJoin(
      {
        token: () => (started.push('token'), token.promise),
        sdk: () => (started.push('sdk'), sdk.promise),
        e2ee: () => (started.push('e2ee'), e2ee.promise),
        microphone: async (loaded) => {
          started.push('microphone');
          return (await loaded).open();
        },
        filter: () => (started.push('filter'), filter.promise),
        releaseMicrophone: vi.fn(),
        releaseE2ee: vi.fn(),
      },
      timings,
    );
    // Everything has gone out already, without anything having finished.
    expect(started.sort()).toEqual(['e2ee', 'filter', 'microphone', 'sdk', 'token']);

    advance(40);
    sdk.resolve({ open: () => mic.promise });
    await flush();
    // The encryption (generating the keys, starting the worker) takes less than the token.
    advance(20);
    e2ee.resolve('keys');
    await flush();
    advance(40);
    token.resolve('jwt');

    // With token, SDK and encryption it can already connect, even if the microphone and the filter carry on.
    const prepared = await ready;
    expect(prepared.token).toBe('jwt');
    expect(prepared.e2ee).toBe('keys');
    expect(prepared.microphone).not.toBeNull();

    advance(300);
    mic.resolve('track');
    filter.resolve('rnnoise');
    expect(await prepared.microphone).toEqual(outcome({ ok: true, value: 'track' }));
    expect(await prepared.filter).toEqual(outcome({ ok: true, value: 'rnnoise' }));
    expect(
      [...timings.steps()].sort((a, b) => a.end - b.end || a.step.localeCompare(b.step)),
    ).toEqual([
      step({ step: 'sdk', start: 0, end: 40 }),
      step({ step: 'e2ee', start: 0, end: 60 }),
      step({ step: 'token', start: 0, end: 100 }),
      step({ step: 'microphone', start: 0, end: 400 }),
      step({ step: 'noiseFilter', start: 0, end: 400 }),
    ]);
  });

  it('without a microphone (no permission) it joins anyway, to listen', async () => {
    const prepared = await prepareJoin(
      {
        token: () => Promise.resolve('jwt'),
        sdk: () => Promise.resolve({}),
        ...withE2ee,
        microphone: () => Promise.reject(new DOMException('no', 'NotAllowedError')),
        filter: null,
        releaseMicrophone: vi.fn(),
      },
      stopwatch(),
    );
    expect((await prepared.microphone)?.ok).toBe(false);
    expect(prepared.filter).toBeNull();
  });

  it('without a token it does not join, and the microphone and encryption being prepared are released', async () => {
    const releaseMic = vi.fn();
    const releaseE2ee = vi.fn();
    const mic = byHand<string>();
    const e2ee = byHand<string>();
    await expect(
      prepareJoin(
        {
          token: () => Promise.reject(new Error('403')),
          sdk: () => Promise.resolve({}),
          e2ee: () => e2ee.promise,
          microphone: () => mic.promise,
          filter: () => Promise.resolve('rnnoise'),
          releaseMicrophone: releaseMic,
          releaseE2ee,
        },
        stopwatch(),
      ),
    ).rejects.toThrow('403');
    // Even if they're obtained after knowing it won't join.
    mic.resolve('track');
    e2ee.resolve('keys');
    await flush();
    expect(releaseMic).toHaveBeenCalledWith('track');
    expect(releaseE2ee).toHaveBeenCalledWith('keys');
  });

  it('a browser that cannot encrypt does not join', async () => {
    const releaseMic = vi.fn();
    await expect(
      prepareJoin(
        {
          token: () => Promise.resolve('jwt'),
          sdk: () => Promise.resolve({}),
          e2ee: () => Promise.reject(new Error('no e2ee')),
          microphone: () => Promise.resolve('track'),
          filter: null,
          releaseMicrophone: releaseMic,
          releaseE2ee: vi.fn(),
        },
        stopwatch(),
      ),
    ).rejects.toThrow('no e2ee');
    await flush();
    expect(releaseMic).toHaveBeenCalledWith('track');
  });

  it('if the SDK does not load it does not join either', async () => {
    await expect(
      prepareJoin(
        {
          token: () => Promise.resolve('jwt'),
          sdk: () => Promise.reject(new Error('chunk')),
          ...withE2ee,
          microphone: async (sdk) => {
            await sdk;
            return 'track';
          },
          filter: null,
          releaseMicrophone: vi.fn(),
        },
        stopwatch(),
      ),
    ).rejects.toThrow('chunk');
  });

  it('without a microphone to open (muted), it is not even requested', async () => {
    const prepared = await prepareJoin(
      {
        token: () => Promise.resolve('jwt'),
        sdk: () => Promise.resolve({}),
        ...withE2ee,
        microphone: null,
        filter: null,
        releaseMicrophone: vi.fn(),
      },
      stopwatch(),
    );
    expect(prepared.microphone).toBeNull();
  });
});

describe('stepTimings', () => {
  it('gives each step with its start and end, in ms', () => {
    const { clock, advance } = fakeClock();
    const timings = stopwatch(clock);
    advance(12);
    timings.record('signal', 3);
    expect(stepTimings(timings.steps())).toEqual({ signal: { startMs: 3, endMs: 12 } });
  });
});
