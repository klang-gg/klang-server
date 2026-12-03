import { describe, expect, it } from 'vitest';

import {
  limiterMakeupCompensation,
  safetyCurve,
  snapToHundred,
  LIMITER,
  storedPercentage,
  volumeOutput,
  MAX_VOLUME,
  type VolumeOutput,
} from './volume.js';

/** The expected output, typed so that renaming its fields reaches these literals too. */
const output = (expected: VolumeOutput) => expected;

describe('storedPercentage', () => {
  it('with nothing stored, 100 %', () => {
    expect(storedPercentage(null)).toBe(100);
    expect(storedPercentage('')).toBe(100);
  });

  it('what was stored before (0 to 100) applies as is', () => {
    expect(storedPercentage('0')).toBe(0);
    expect(storedPercentage('35')).toBe(35);
    expect(storedPercentage('100')).toBe(100);
  });

  it('now goes up to 500, and no further', () => {
    expect(storedPercentage('250')).toBe(250);
    expect(storedPercentage('500')).toBe(500);
    expect(storedPercentage('900')).toBe(MAX_VOLUME);
    expect(storedPercentage('-20')).toBe(0);
  });

  it('what is not a number, 100 % (it used to give NaN)', () => {
    expect(storedPercentage('mucho')).toBe(100);
    expect(storedPercentage('Infinity')).toBe(100);
  });
});

describe('volumeOutput', () => {
  it('up to 100 %, the element, as always', () => {
    expect(volumeOutput(100, 100, true)).toEqual(output({ route: 'element', volume: 1 }));
    expect(volumeOutput(40, 100, true)).toEqual(output({ route: 'element', volume: 0.4 }));
    expect(volumeOutput(0, 100, true)).toEqual(output({ route: 'element', volume: 0 }));
  });

  it('above, Web Audio with the gain', () => {
    expect(volumeOutput(500, 100, true)).toEqual(output({ route: 'boost', gain: 5 }));
    expect(volumeOutput(105, 100, true)).toEqual(output({ route: 'boost', gain: 1.05 }));
  });

  it('the general volume multiplies', () => {
    expect(volumeOutput(400, 50, true)).toEqual(output({ route: 'boost', gain: 2 }));
    expect(volumeOutput(80, 50, true)).toEqual(output({ route: 'element', volume: 0.4 }));
    // If with the general one it doesn't go beyond 1, not even Web Audio is needed.
    expect(volumeOutput(150, 50, true)).toEqual(output({ route: 'element', volume: 0.75 }));
  });

  it('the general one does not go beyond 100 %, like its bar in Settings', () => {
    expect(volumeOutput(100, 200, true)).toEqual(output({ route: 'element', volume: 1 }));
    expect(volumeOutput(200, 150, true)).toEqual(output({ route: 'boost', gain: 2 }));
  });

  it('where it cannot go beyond 100 %, it stays at 1 through the element', () => {
    expect(volumeOutput(500, 100, false)).toEqual(output({ route: 'element', volume: 1 }));
    expect(volumeOutput(60, 100, false)).toEqual(output({ route: 'element', volume: 0.6 }));
  });

  it('what goes out of range is clamped', () => {
    expect(volumeOutput(800, 100, true)).toEqual(output({ route: 'boost', gain: 5 }));
    expect(volumeOutput(-10, 100, true)).toEqual(output({ route: 'element', volume: 0 }));
  });
});

describe('snapToHundred', () => {
  it('from 90 to 110 it stays at 100', () => {
    for (const value of [90, 95, 100, 105, 110]) expect(snapToHundred(value)).toBe(100);
  });

  it('outside that, what is chosen', () => {
    for (const value of [0, 85, 115, 300, 500]) expect(snapToHundred(value)).toBe(value);
  });
});

describe('limiterMakeupCompensation', () => {
  it('undoes the compressor rise: (1 / full-scale gain) ^ 0.6', () => {
    // −3 dB and ratio 20: at full scale it comes out at −2.85 dB, and the compressor raises 1.71 dB.
    const riseDb = 0.6 * 3 * (1 - 1 / 20);
    expect(limiterMakeupCompensation()).toBeCloseTo(10 ** (-riseDb / 20), 10);
    expect(20 * Math.log10(limiterMakeupCompensation())).toBeCloseTo(-1.71, 2);
  });

  it('without threshold (0 dB) there is nothing to undo', () => {
    expect(limiterMakeupCompensation({ thresholdDb: 0, ratio: 20 })).toBe(1);
  });

  it('the real limiter: hard knee and maximum ratio', () => {
    expect(LIMITER.kneeDb).toBe(0);
    expect(LIMITER.ratio).toBe(20);
  });
});

describe('safetyCurve', () => {
  const curve = safetyCurve();
  const at = (x: number) => curve[Math.round(((x + 1) / 2) * (curve.length - 1))] ?? NaN;

  it('up to 0.8 it leaves the signal the same', () => {
    for (const x of [-0.8, -0.5, 0, 0.3, 0.8]) expect(at(x)).toBeCloseTo(x, 3);
  });

  it('above, it bends it without ever going beyond 1', () => {
    expect(at(0.9)).toBeLessThan(0.9);
    expect(at(0.9)).toBeGreaterThan(0.85);
    expect(at(1)).toBeLessThan(0.96);
    expect(Math.max(...curve.map(Math.abs))).toBeLessThan(1);
  });

  it('is symmetric and always increasing (it neither inverts nor repeats)', () => {
    expect(at(-0.95)).toBeCloseTo(-at(0.95), 6);
    for (let i = 1; i < curve.length; i++) {
      expect(curve[i] ?? 0).toBeGreaterThan(curve[i - 1] ?? 0);
    }
  });
});
