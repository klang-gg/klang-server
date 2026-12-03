/**
 * The viewer as a witness of a screen's quality (docs/05, enforced screen share
 * quality) and, since 0.0.18, of the cameras they see in a DM or group call (enforced
 * camera quality).
 *
 * Whoever **watches** a screen measures what reaches them (from the receiver's `getStats()`:
 * size of the decoded frames, frames and bytes received) and takes an average every
 * `MEASUREMENT_WINDOW_MS` (20 s). Averages, not peaks: a key frame counts no more than what it
 * weighs spread over the window, and the size is the median of the readings.
 *
 * The API is only told when the average goes beyond the lowest that can be shared (720p30,
 * with its margins). The API answers with the quality that person is allowed; it's kept and
 * not reported again while the stream doesn't go beyond it. A legitimate Pro screen thus gives
 * one report per viewer, and only a modified client gives repeated reports.
 *
 * With cameras it's the same, with their table (`cameraExcesses`) and for **all** those seen
 * at once: one witness instance per source (`SCREEN_RULES`, `CAMERA_RULES`). A normal camera never
 * goes beyond its plan, so none is reported.
 *
 * Here the pure part, with tests. Who reads the stats and calls the API, in `voice.ts`.
 */
import {
  LOWEST_CAMERA_QUALITY,
  LOWEST_SCREEN_SHARE_QUALITY,
  MEASUREMENT_WINDOW_MS,
  cameraExcesses,
  screenShareExcesses,
  type VideoQuality,
  type QualityExcess,
  type QualityReportSource,
  type VideoMeasurement,
} from '@klang/shared';

/**
 * How often the receivers of the screen being watched and of the arriving cameras are read.
 * One round's readings go together: Chromium caches the connection's report for a few
 * milliseconds, so several cameras cost almost what one does (and the active-speaker meter
 * already reads the audio receivers every 80 ms).
 */
export const WITNESS_INTERVAL_MS = 2_000;

/** What changes from one source to another: what's reported and what it's compared with. */
export interface WitnessRules {
  readonly source: QualityReportSource;
  /** The lowest any plan allows: below it nothing is reported. */
  readonly minimum: VideoQuality;
  readonly excesses: (
    measurement: Pick<VideoMeasurement, 'width' | 'height' | 'fps' | 'bitrate'>,
    allowed: VideoQuality,
  ) => QualityExcess[];
}

export const SCREEN_RULES: WitnessRules = {
  source: 'screen',
  minimum: LOWEST_SCREEN_SHARE_QUALITY,
  excesses: screenShareExcesses,
};

export const CAMERA_RULES: WitnessRules = {
  source: 'camera',
  minimum: LOWEST_CAMERA_QUALITY,
  excesses: cameraExcesses,
};

/** A reading of the video `inbound-rtp` of the screen being watched. */
export interface ReceiveSample {
  /** The reading's `timestamp`, in ms. */
  readonly t: number;
  readonly bytes: number;
  readonly frames: number;
  readonly width: number;
  readonly height: number;
}

/**
 * The average of a window of readings: bitrate and fps from the difference between the first
 * and the last (what was received in between, key frames included, spread over time), and the
 * size, the median of the readings with an image. Null if there's nothing to go on (fewer than
 * two readings, or the counter went backwards because it resubscribed).
 */
export function summarizeWindow(samples: readonly ReceiveSample[]): VideoMeasurement | null {
  const first = samples[0];
  const last = samples.at(-1);
  if (!first || !last || last.t <= first.t) return null;
  if (last.bytes < first.bytes || last.frames < first.frames) return null;
  const sizes = samples
    .filter((m) => m.width > 0 && m.height > 0)
    .map((m) => ({ width: m.width, height: m.height }))
    .sort((a, b) => a.width * a.height - b.width * b.height);
  const median = sizes[Math.floor(sizes.length / 2)];
  if (!median) return null;
  const seconds = (last.t - first.t) / 1000;
  return {
    width: median.width,
    height: median.height,
    fps: (last.frames - first.frames) / seconds,
    bitrate: ((last.bytes - first.bytes) * 8) / seconds,
    seconds: seconds,
  };
}

/**
 * The windows of each screen (or camera) being watched and what the API has said each person
 * can send. One instance per source.
 */
export class QualityWitness {
  private readonly windows = new Map<string, ReceiveSample[]>();
  private readonly allowed = new Map<string, VideoQuality>();

  constructor(readonly rules: WitnessRules = SCREEN_RULES) {}

  /**
   * Records a reading of someone's screen. When the window reaches `MEASUREMENT_WINDOW_MS`, it
   * returns its average and starts another from this reading.
   */
  record(userId: string, sample: ReceiveSample): VideoMeasurement | null {
    const window = this.windows.get(userId) ?? [];
    const previous = window.at(-1);
    // It has resubscribed (the counters start from zero): new window.
    if (previous && (sample.bytes < previous.bytes || sample.t <= previous.t)) {
      this.windows.set(userId, [sample]);
      return null;
    }
    window.push(sample);
    this.windows.set(userId, window);
    const first = window[0];
    if (!first || sample.t - first.t < MEASUREMENT_WINDOW_MS) return null;
    this.windows.set(userId, [sample]);
    return summarizeWindow(window);
  }

  /**
   * Whether an average has to be told to the API: if it goes beyond what that person is known
   * to be able to send (what the API answered), or beyond 720p30 if it isn't known yet.
   */
  shouldReport(userId: string, measurement: VideoMeasurement): boolean {
    const allowed = this.allowed.get(userId) ?? this.rules.minimum;
    return this.rules.excesses(measurement, allowed).length > 0;
  }

  /** What the API has said that person can send. */
  allow(userId: string, quality: VideoQuality): void {
    this.allowed.set(userId, quality);
  }

  /** Stops watching it (or they've stopped sharing): all of theirs, out. Without anyone, everyone. */
  forget(userId?: string): void {
    if (userId === undefined) {
      this.windows.clear();
      this.allowed.clear();
      return;
    }
    this.windows.delete(userId);
    this.allowed.delete(userId);
  }

  /**
   * Stops measuring everyone except whoever is watched (the screen that's open, or those whose
   * camera is arriving), without forgetting what's allowed.
   */
  keepOnly(who: string | null | ReadonlySet<string>): void {
    const kept = typeof who === 'string' || who === null ? new Set([who]) : who;
    for (const other of [...this.windows.keys()]) {
      if (!kept.has(other)) this.windows.delete(other);
    }
  }
}
