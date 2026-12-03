/**
 * Voice leveler: a gentle automatic gain and a limiter (docs/05, noise
 * suppression). It goes after RNNoise, in its own AudioWorklet
 * (`leveler.worklet.ts`), without dependencies.
 *
 * Why: the browser's automatic gain was turned off by default (in Chrome it moves the system
 * microphone volume and is heard as pumping), and without it a weak microphone stays very low.
 * This is the one we'd want it to be:
 *
 * - **It only learns with voice.** It measures the level in ~100 ms windows and only moves the
 *   gain if it's above an absolute threshold (−50 dBFS) and at least 10 dB above the noise
 *   floor, which follows the level downwards at once and upwards slowly (3 dB/s). Voice comes
 *   in bursts over that floor; a constant noise, even if loud, stays on it and doesn't raise
 *   the gain. Without voice, the gain stays where it was: there's no pumping.
 * - **Slowly.** It rises 6 dB per second at most and falls 24: a shout doesn't trigger it and a
 *   weak sentence doesn't sink it.
 * - **Bounded.** Between −6 and +12 dB, towards a −20 dBFS average level.
 * - **Limiter** at −1 dBFS at the end: what slips through (a laugh, a knock on the table)
 *   doesn't saturate the codec. Immediate attack and release in ~60 ms.
 *
 * Pure and with tests: it works on blocks of samples, like the worklet.
 */

const dB = (linear: number): number => 20 * Math.log10(Math.max(linear, 1e-9));
const linear = (db: number): number => 10 ** (db / 20);

export interface LevelerOptions {
  readonly sampleRate: number;
  /** Average level the voice is brought to, in dBFS (RMS). */
  readonly targetDb?: number;
  readonly maxGainDb?: number;
  readonly minGainDb?: number;
  /** Below this (dBFS) nothing is voice and the gain doesn't move. */
  readonly voiceThresholdDb?: number;
  /** The limiter's ceiling, in peak dBFS. */
  readonly ceilingDb?: number;
}

export class Leveler {
  private readonly sampleRate: number;
  private readonly targetDb: number;
  private readonly maxDb: number;
  private readonly minDb: number;
  private readonly thresholdDb: number;
  private readonly ceiling: number;
  /** Average energy (RMS²) of the last ~100 ms. */
  private energy = 0;
  /** The current gain, in dB. */
  private gainDb = 0;
  /** The limiter's reduction (linear, 1 = none). */
  private limit = 1;
  /** The noise floor, in dB; null until the first block. */
  private floorDb: number | null = null;

  constructor(options: LevelerOptions) {
    this.sampleRate = options.sampleRate;
    this.targetDb = options.targetDb ?? -20;
    this.maxDb = options.maxGainDb ?? 12;
    this.minDb = options.minGainDb ?? -6;
    this.thresholdDb = options.voiceThresholdDb ?? -50;
    this.ceiling = linear(options.ceilingDb ?? -1);
  }

  /** The current gain, in dB (for tests and debugging). */
  get gain(): number {
    return this.gainDb;
  }

  /** Processes a block in place. */
  process(block: Float32Array): void {
    const n = block.length;
    if (n === 0) return;
    const seconds = n / this.sampleRate;

    // 1. The level, with a ~100 ms average.
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const m = block[i] ?? 0;
      sum += m * m;
    }
    const alpha = 1 - Math.exp(-seconds / 0.1);
    this.energy += alpha * (sum / n - this.energy);
    const levelDb = dB(Math.sqrt(this.energy));
    const blockDb = dB(Math.sqrt(sum / n));

    // The noise floor: it falls at once and rises slowly, without going above the block.
    this.floorDb =
      this.floorDb === null || blockDb < this.floorDb
        ? blockDb
        : Math.min(blockDb, this.floorDb + 3 * seconds);

    // 2. The gain: it only moves with voice (the average and the block itself above the
    // threshold, and the block well above the floor: the average's tail when a sentence ends
    // and constant noise don't count), slowly and bounded.
    const before = this.gainDb;
    const isVoice =
      levelDb > this.thresholdDb && blockDb > this.thresholdDb && blockDb > this.floorDb + 10;
    if (isVoice) {
      const wanted = Math.min(this.maxDb, Math.max(this.minDb, this.targetDb - levelDb));
      const step = wanted > this.gainDb ? 6 * seconds : 24 * seconds;
      const difference = wanted - this.gainDb;
      this.gainDb += Math.sign(difference) * Math.min(Math.abs(difference), step);
    }

    // 3. It's applied, going from the previous gain to the new one along the block (without
    // audible steps), with the limiter sample by sample.
    const from = linear(before);
    const to = linear(this.gainDb);
    const release = 1 - Math.exp(-1 / (0.06 * this.sampleRate));
    for (let i = 0; i < n; i++) {
      const g = from + ((to - from) * (i + 1)) / n;
      const sample = (block[i] ?? 0) * g;
      this.limit += release * (1 - this.limit);
      if (Math.abs(sample) * this.limit > this.ceiling)
        this.limit = this.ceiling / Math.abs(sample);
      block[i] = sample * this.limit;
    }
  }
}
