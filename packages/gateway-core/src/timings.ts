/**
 * How long a handshake takes, by phase (Klang 0.0.26, U18): from a valid `IDENTIFY` to the
 * `READY` written, and from a valid `RESUME` to the `RESUMED`. Both gateways use it.
 *
 * Two outputs, because `/metrics` is only reachable through the hosting platform's private
 * network:
 * - a histogram per phase for `/metrics` (`LatencyHistogram`), like the fanout one;
 * - a summary per window (`TimingWindow`), which each process logs every ten minutes as one
 *   line, `ready timing`, with the count, p50, p95 and max of each phase. Only if there was
 *   some handshake in the window, and never one line per connection.
 *
 * The phases are named by whoever measures (`Stopwatch.lap`): the summary and the histogram
 * take whatever comes, in the order it first came.
 */

/** Upper bounds of the histogram, in milliseconds: a READY lives between 10 ms and a second. */
export const HANDSHAKE_BUCKETS_MS = [5, 10, 25, 50, 100, 200, 500, 1000, 2500] as const;

/** Every how long each process logs its summary. */
export const TIMING_SUMMARY_INTERVAL_MS = 10 * 60_000;

/**
 * Samples kept per window for the percentiles. A reconnect storm after a deploy can bring
 * thousands of handshakes in ten minutes: past this many, a uniform sample of them is kept
 * (reservoir sampling), so memory is bounded and the percentiles still describe the whole
 * window. The count and the max are always exact.
 */
export const WINDOW_SAMPLES_LIMIT = 2000;

/** One handshake: milliseconds per phase, plus `total`. */
export type TimingSample = Readonly<Record<string, number>>;

export interface Stopwatch {
  /** Adds the time since the previous lap (or the start) to `phase`. Repeating a phase adds up. */
  readonly lap: (phase: string) => void;
  /** Records under `name` the time since the start, without closing a lap (a partial total). */
  readonly split: (name: string) => void;
  /** The phases, the splits and `total`, the time since the start. */
  readonly finish: () => TimingSample;
}

export function createStopwatch(now: () => number = () => performance.now()): Stopwatch {
  const startedAt = now();
  let last = startedAt;
  const values: Record<string, number> = {};
  return {
    lap(phase) {
      const at = now();
      values[phase] = (values[phase] ?? 0) + (at - last);
      last = at;
    },
    split(name) {
      values[name] = now() - startedAt;
    },
    finish() {
      return { ...values, total: now() - startedAt };
    },
  };
}

/** What a measured function needs from the stopwatch it's handed. */
export type Laps = Pick<Stopwatch, 'lap' | 'split'>;

/** A stopwatch that measures nothing: for whoever calls a measured function from elsewhere. */
export const NO_STOPWATCH: Laps = {
  lap: () => undefined,
  split: () => undefined,
};

/** Nearest-rank percentile of values already sorted in ascending order (`p` from 0 to 100). */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1] ?? 0;
}

export interface PhaseSummary {
  readonly p50: number;
  readonly p95: number;
  readonly max: number;
}

export interface TimingSummary {
  /** Handshakes in the window (all of them, even past the sample limit). */
  readonly count: number;
  /** Per phase, in milliseconds rounded to a tenth. */
  readonly phases: Readonly<Record<string, PhaseSummary>>;
}

function round(milliseconds: number): number {
  return Math.round(milliseconds * 10) / 10;
}

export interface TimingWindow {
  readonly observe: (sample: TimingSample) => void;
  /** The summary of the window so far, or null if it's empty; the window starts again. */
  readonly drain: () => TimingSummary | null;
}

export function createTimingWindow(
  options: { limit?: number; random?: () => number } = {},
): TimingWindow {
  const limit = options.limit ?? WINDOW_SAMPLES_LIMIT;
  const random = options.random ?? Math.random;
  let samples: TimingSample[] = [];
  let count = 0;
  let max = new Map<string, number>();

  return {
    observe(sample) {
      count++;
      for (const [phase, value] of Object.entries(sample)) {
        max.set(phase, Math.max(max.get(phase) ?? 0, value));
      }
      if (samples.length < limit) {
        samples.push(sample);
        return;
      }
      // Reservoir sampling: the count-th sample replaces one of the kept with probability
      // limit / count, so every handshake of the window has the same chance of being kept.
      const slot = Math.floor(random() * count);
      if (slot < limit) samples[slot] = sample;
    },
    drain() {
      if (count === 0) return null;
      const phases: Record<string, PhaseSummary> = {};
      for (const [phase, highest] of max) {
        const values = samples
          .flatMap((sample) => {
            const value = sample[phase];
            return value === undefined ? [] : [value];
          })
          .sort((a, b) => a - b);
        phases[phase] = {
          p50: round(percentile(values, 50)),
          p95: round(percentile(values, 95)),
          max: round(highest),
        };
      }
      const summary = { count, phases };
      samples = [];
      count = 0;
      max = new Map();
      return summary;
    },
  };
}

/**
 * A Prometheus histogram of milliseconds by phase, rendered in seconds like the fanout one:
 * `<name>_bucket{phase="…",le="…"}`, `_sum` and `_count`.
 */
export interface LatencyHistogram {
  readonly observe: (sample: TimingSample) => void;
  readonly render: (name: string, help: string) => string[];
}

export function createLatencyHistogram(
  buckets: readonly number[] = HANDSHAKE_BUCKETS_MS,
): LatencyHistogram {
  const byPhase = new Map<string, { counts: number[]; total: number; sum: number }>();

  return {
    observe(sample) {
      for (const [phase, milliseconds] of Object.entries(sample)) {
        let entry = byPhase.get(phase);
        if (entry === undefined) {
          entry = { counts: new Array<number>(buckets.length).fill(0), total: 0, sum: 0 };
          byPhase.set(phase, entry);
        }
        entry.total++;
        entry.sum += milliseconds;
        for (const [index, bound] of buckets.entries()) {
          if (milliseconds <= bound) entry.counts[index] = (entry.counts[index] ?? 0) + 1;
        }
      }
    },
    render(name, help) {
      const lines = [`# HELP ${name} ${help}`, `# TYPE ${name} histogram`];
      for (const [phase, entry] of byPhase) {
        for (const [index, bound] of buckets.entries()) {
          lines.push(
            `${name}_bucket{phase="${phase}",le="${String(bound / 1000)}"} ${String(entry.counts[index] ?? 0)}`,
          );
        }
        lines.push(
          `${name}_bucket{phase="${phase}",le="+Inf"} ${String(entry.total)}`,
          `${name}_sum{phase="${phase}"} ${String(entry.sum / 1000)}`,
          `${name}_count{phase="${phase}"} ${String(entry.total)}`,
        );
      }
      return lines;
    },
  };
}

/**
 * Every `intervalMs`, the summary of each window that had handshakes, to `report` (which logs
 * it). Returns the function that stops it. The timer doesn't keep the process alive.
 */
export function scheduleTimingSummaries(
  windows: Readonly<Record<string, TimingWindow>>,
  report: (handshake: string, summary: TimingSummary) => void,
  intervalMs: number = TIMING_SUMMARY_INTERVAL_MS,
): () => void {
  const timer = setInterval(() => {
    for (const [handshake, window] of Object.entries(windows)) {
      const summary = window.drain();
      if (summary !== null) report(handshake, summary);
    }
  }, intervalMs);
  timer.unref();
  return () => {
    clearInterval(timer);
  };
}
