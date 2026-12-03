/**
 * The volume of each person and of their screen's sound, from 0 to 500 % (docs/05,
 * per-person volume). The pure part, with tests: from what's stored to the percentage,
 * from the percentage to how it's applied, and the limiter that goes above 100 %.
 *
 * Up to 100 % it sounds through its `<audio>`, as always (`volume` doesn't go beyond 1).
 * Above, through Web Audio: a gain and a limiter (`volume-boost.ts`).
 */

/** How far someone can be raised. Discord goes up to 200 %. */
export const MAX_VOLUME = 500;
/** What the `<audio>` alone gives; above it Web Audio is needed. */
export const NORMAL_VOLUME = 100;
/** How much the slider moves with each arrow. */
export const VOLUME_STEP = 5;
/** How much 100 % attracts when dragging: from 90 to 110 it stays at 100. */
const MAGNET = 10;

/**
 * What's stored in this browser, as a percentage. With nothing stored, 100 %; the old values
 * (from 0 to 100) still apply as they are; what isn't a number, 100 %.
 */
export function storedPercentage(stored: string | null): number {
  if (stored === null || stored.trim() === '') return NORMAL_VOLUME;
  const value = Number(stored);
  if (!Number.isFinite(value)) return NORMAL_VOLUME;
  return Math.max(0, Math.min(MAX_VOLUME, Math.round(value)));
}

/** How a track sounds: through its `<audio>` (up to 1) or through Web Audio with its gain. */
export type VolumeOutput =
  | { readonly route: 'element'; readonly volume: number }
  | { readonly route: 'boost'; readonly gain: number };

/**
 * From the person's percentage and the general volume in Settings › Voice to how it's applied.
 * The general one multiplies and, like the bar in Settings, doesn't go beyond 100 %. Web Audio
 * is only used if it really has to go up (more than 1) and it can (`canBoost`: there's an
 * audio context running and it goes out through the chosen device); if not, the element, as
 * until now, without going beyond 1.
 */
export function volumeOutput(percentage: number, general: number, canBoost: boolean): VolumeOutput {
  const person = Math.max(0, Math.min(MAX_VOLUME, percentage)) / 100;
  const total = person * (Math.max(0, Math.min(NORMAL_VOLUME, general)) / 100);
  if (total <= 1 || !canBoost) return { route: 'element', volume: Math.min(1, total) };
  return { route: 'boost', gain: total };
}

/** When dragging with the mouse, 100 % attracts: going back to it is easy. The keys don't. */
export function snapToHundred(value: number): number {
  return Math.abs(value - NORMAL_VOLUME) <= MAGNET ? NORMAL_VOLUME : value;
}

/**
 * The limiter after the gain: a `DynamicsCompressorNode` with a hard knee and the maximum
 * ratio, which only touches what goes above −3 dBFS (a shout at 500 %) and leaves everything
 * else the same. The attack, the shortest it admits without clicks; the release, fast so it
 * isn't noticed that it went down.
 */
export const LIMITER = {
  thresholdDb: -3,
  kneeDb: 0,
  ratio: 20,
  attackS: 0.002,
  releaseS: 0.15,
} as const;

/**
 * The Web Audio compressor always raises what comes out (the "makeup gain", from the
 * standard: `(1 / full-scale gain) ^ 0.6`), also what it doesn't compress. This undoes it, so
 * that below the threshold exactly the requested gain comes out: from 100 % to 105 % there
 * can't be a jump. With a hard knee, at full scale (0 dB) it outputs
 * `threshold + (0 − threshold) / ratio`.
 */
export function limiterMakeupCompensation(
  limiter: { readonly thresholdDb: number; readonly ratio: number } = LIMITER,
): number {
  const fullScaleDb = limiter.thresholdDb * (1 - 1 / limiter.ratio);
  const riseDb = -fullScaleDb * 0.6;
  return 10 ** (-riseDb / 20);
}

/** Up to where the safety net lets the signal through as is (−1.9 dBFS). */
const LINEAR_UP_TO = 0.8;
/** What's left above, up to the ceiling it tends to (0.98). */
const HEADROOM = 0.18;

/**
 * The safety net after the limiter, for a `WaveShaperNode`: the Web Audio compressor isn't an
 * exact peak limiter, and with a strong hit at 500 % some slip above 1 (measured: 1.014). Up
 * to 0.8 it leaves it the same; above, it bends it gently (tanh) towards 0.98, never going
 * beyond 1. What comes in above 1 comes out at the end of the curve (0.95). Without
 * oversampling: it adds no latency.
 */
export function safetyCurve(points = 2049): Float32Array<ArrayBuffer> {
  const curve = new Float32Array(points);
  for (let i = 0; i < points; i++) {
    const x = (i / (points - 1)) * 2 - 1;
    const over = Math.abs(x) - LINEAR_UP_TO;
    curve[i] =
      over <= 0 ? x : Math.sign(x) * (LINEAR_UP_TO + HEADROOM * Math.tanh(over / HEADROOM));
  }
  return curve;
}
