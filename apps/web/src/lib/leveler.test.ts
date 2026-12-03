import { describe, expect, it } from 'vitest';

import { Leveler } from './leveler.js';

const SAMPLE_RATE = 48_000;
const BLOCK = 128;

/** A tone (the voice, for these sums) with that RMS in dBFS, in blocks of 128. */
function tone(rmsDb: number, seconds: number, from = 0): Float32Array[] {
  const amplitude = 10 ** (rmsDb / 20) * Math.SQRT2;
  const total = Math.round(seconds * SAMPLE_RATE);
  const blocks: Float32Array[] = [];
  for (let i = 0; i < total; i += BLOCK) {
    const block = new Float32Array(BLOCK);
    for (let j = 0; j < BLOCK; j++) {
      block[j] = amplitude * Math.sin((2 * Math.PI * 220 * (from + i + j)) / SAMPLE_RATE);
    }
    blocks.push(block);
  }
  return blocks;
}

/** As people talk: in bursts (300 ms of voice, 200 of pause), after a silence. */
function voice(rmsDb: number, seconds: number): Float32Array[] {
  const blocks: Float32Array[] = [...tone(-90, 0.3)];
  for (let t = 0; t < seconds; t += 0.5) blocks.push(...tone(rmsDb, 0.3), ...tone(-90, 0.2));
  return blocks;
}

function rmsDb(blocks: readonly Float32Array[]): number {
  let sum = 0;
  let n = 0;
  for (const b of blocks) {
    for (const m of b) {
      sum += m * m;
      n += 1;
    }
  }
  return 20 * Math.log10(Math.sqrt(sum / n));
}

function peak(blocks: readonly Float32Array[]): number {
  let max = 0;
  for (const b of blocks) for (const m of b) max = Math.max(max, Math.abs(m));
  return max;
}

describe('Nivelador', () => {
  it('raises a weak voice towards −20 dBFS, slowly', () => {
    const leveler = new Leveler({ sampleRate: SAMPLE_RATE });
    const first = voice(-32, 0.5);
    for (const b of first) leveler.process(b);
    // At first, almost the same: it doesn't jump up (6 dB/s, and only while talking).
    expect(leveler.gain).toBeLessThan(3);
    for (const b of voice(-32, 6)) leveler.process(b);
    // Then, the 12 dB that were missing (from −32 to −20).
    expect(leveler.gain).toBeCloseTo(12, 0);
    const sentence = tone(-32, 0.3);
    for (const b of sentence) leveler.process(b);
    expect(rmsDb(sentence)).toBeCloseTo(-20, 0);
  });

  it('a constant noise does not raise the gain, even if loud', () => {
    const leveler = new Leveler({ sampleRate: SAMPLE_RATE });
    for (const b of tone(-40, 4)) leveler.process(b);
    expect(leveler.gain).toBe(0);
  });

  it('does not rise more than 12 dB, even if the voice is very weak', () => {
    const leveler = new Leveler({ sampleRate: SAMPLE_RATE });
    for (const b of voice(-42, 8)) leveler.process(b);
    expect(leveler.gain).toBeLessThanOrEqual(12);
  });

  it('without voice it does not move: the noise left after RNNoise is not raised', () => {
    const leveler = new Leveler({ sampleRate: SAMPLE_RATE });
    for (const b of tone(-55, 3)) leveler.process(b);
    expect(leveler.gain).toBe(0);
  });

  it('after a sentence, in silence, the gain stays where it was (no pumping)', () => {
    const leveler = new Leveler({ sampleRate: SAMPLE_RATE });
    for (const b of voice(-30, 2)) leveler.process(b);
    const after = leveler.gain;
    expect(after).toBeGreaterThan(0);
    for (const b of tone(-70, 2)) leveler.process(b);
    expect(leveler.gain).toBe(after);
  });

  it('lowers a very loud voice, by 6 dB at most, and the limiter does not let it go above −1 dBFS', () => {
    const leveler = new Leveler({ sampleRate: SAMPLE_RATE });
    const blocks = voice(-4, 3);
    for (const b of blocks) leveler.process(b);
    expect(leveler.gain).toBeCloseTo(-6, 0);
    expect(peak(blocks)).toBeLessThanOrEqual(10 ** (-1 / 20) + 1e-6);
  });

  it('a sudden knock does not saturate', () => {
    const leveler = new Leveler({ sampleRate: SAMPLE_RATE });
    for (const b of voice(-30, 2)) leveler.process(b);
    const knock = tone(0, 0.05);
    for (const b of knock) leveler.process(b);
    expect(peak(knock)).toBeLessThanOrEqual(10 ** (-1 / 20) + 1e-6);
  });
});
