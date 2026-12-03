/**
 * Joining voice fast (docs/05, joining voice in parallel).
 *
 * What doesn't depend on the connection goes out at the same time as the token: loading
 * `livekit-client`, opening the microphone (`getUserMedia`, which on Windows takes 100 to
 * 500 ms to open the device) and loading RNNoise. They used to go in a row after connecting,
 * and the first syllable waited for everything. To connect, only the token and the SDK are
 * awaited; the microphone is published as soon as there's a connection and it's open, and
 * RNNoise is put on top as soon as it loads (with the wasm preloaded at startup, it almost
 * always is already).
 *
 * Here the pure part, with tests: doing the steps at once and recording how long each one
 * takes, for the debug data of the "Voice connection" panel (in English).
 */

/** A step of the join, in ms since it was pressed: when it started and when it ended. */
export interface Step {
  readonly step: StepName;
  readonly start: number;
  readonly end: number;
}

/** The steps, with the name they carry in the debug data. */
export type StepName =
  | 'token'
  | 'sdk'
  | 'e2ee'
  | 'microphone'
  | 'noiseFilter'
  | 'signal'
  | 'media'
  | 'connected'
  | 'published';

/** Records the steps of a join. `clock` in ms (`performance.now()`). */
export function stopwatch(clock: () => number = () => performance.now()) {
  const start = clock();
  const steps: Step[] = [];
  return {
    /** Ms since the start. */
    now: (): number => Math.round(clock() - start),
    /** Records a step that started at `from` (ms since the start) and ends now. */
    record(step: StepName, from: number): void {
      steps.push({ step, start: from, end: Math.round(clock() - start) });
    },
    /** Measures how long a promise takes (also if it fails). */
    async measure<T>(step: StepName, work: () => Promise<T>): Promise<T> {
      const from = Math.round(clock() - start);
      try {
        return await work();
      } finally {
        steps.push({ step, start: from, end: Math.round(clock() - start) });
      }
    },
    steps: (): readonly Step[] => [...steps].sort((a, b) => a.end - b.end),
  };
}

export type Stopwatch = ReturnType<typeof stopwatch>;

/** What's needed to join. The microphone and the filter, only if they apply. */
export interface JoinSteps<Token, Sdk, Mic, Filter, E2ee> {
  readonly token: () => Promise<Token>;
  readonly sdk: () => Promise<Sdk>;
  /**
   * Preparing end-to-end encryption (docs/05): the worker, the ECDH pair and the sender key.
   * It's needed to connect, like the token, and goes at the same time as it.
   */
  readonly e2ee: () => Promise<E2ee>;
  /** Opening the microphone; null if it doesn't apply (muted, deafened…). */
  readonly microphone: ((sdk: Promise<Sdk>) => Promise<Mic>) | null;
  /** Loading the noise filter; null if it's off. */
  readonly filter: (() => Promise<Filter>) | null;
  /** Releases the microphone if in the end the call isn't joined (token denied, no network…). */
  readonly releaseMicrophone: (mic: Mic) => void;
  /** The same with the prepared encryption (for its worker). */
  readonly releaseE2ee: (e2ee: E2ee) => void;
}

/** What came out of a step that can fail without preventing the join. */
export type Outcome<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown };

export interface PreparedJoin<Token, Sdk, Mic, Filter, E2ee> {
  readonly token: Token;
  readonly sdk: Sdk;
  readonly e2ee: E2ee;
  /**
   * The microphone, which keeps opening while connecting: it isn't awaited to connect. It
   * never rejects (without permission or without a device it's `ok: false`); null if it
   * didn't apply.
   */
  readonly microphone: Promise<Outcome<Mic>> | null;
  /** The filter, the same: it's put on as soon as it arrives, with the microphone already published. */
  readonly filter: Promise<Outcome<Filter>> | null;
}

function asOutcome<T>(promise: Promise<T>): Promise<Outcome<T>> {
  return promise.then(
    (value): Outcome<T> => ({ ok: true, value }),
    (error: unknown): Outcome<T> => ({ ok: false, error }),
  );
}

/**
 * Starts at once the token, the SDK load, the encryption, the microphone and the filter, and
 * awaits only what's needed to connect: the token, the SDK and the encryption. The microphone
 * and the filter carry on on their own and are used when they arrive (the microphone is
 * published as soon as there's a connection and it's open; the filter is put on top as soon as
 * it loads).
 *
 * Without token, without SDK or without encryption (a browser that can't) the call isn't
 * joined: it rejects, and the microphone and the encryption, if they were obtained, are
 * released. Without microphone or without filter it is: it joins to listen, or with the
 * browser's suppression.
 */
export async function prepareJoin<Token, Sdk, Mic, Filter, E2ee>(
  steps: JoinSteps<Token, Sdk, Mic, Filter, E2ee>,
  timings: Stopwatch,
): Promise<PreparedJoin<Token, Sdk, Mic, Filter, E2ee>> {
  const sdk = timings.measure('sdk', steps.sdk);
  const e2ee = timings.measure('e2ee', steps.e2ee);
  const open = steps.microphone;
  const load = steps.filter;
  const microphone = open ? asOutcome(timings.measure('microphone', () => open(sdk))) : null;
  const filter = load ? asOutcome(timings.measure('noiseFilter', load)) : null;
  try {
    const [token, loaded, keys] = await Promise.all([
      timings.measure('token', steps.token),
      sdk,
      e2ee,
    ]);
    return { token, sdk: loaded, e2ee: keys, microphone, filter };
  } catch (error) {
    void microphone?.then((r) => {
      if (r.ok) steps.releaseMicrophone(r.value);
    });
    void asOutcome(e2ee).then((r) => {
      if (r.ok) steps.releaseE2ee(r.value);
    });
    throw error;
  }
}

/** The steps as they go in the debug data (in English). */
export function stepTimings(
  steps: readonly Step[],
): Record<string, { startMs: number; endMs: number }> {
  return Object.fromEntries(steps.map((p) => [p.step, { startMs: p.start, endMs: p.end }]));
}
