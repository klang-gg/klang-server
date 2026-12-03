import { describe, expect, it } from 'vitest';

import {
  LOWEST_SCREEN_SHARE_QUALITY,
  screenShareBitrate,
  maxScreenShareBitrate,
  isClearExcess,
  exceedsSize,
  screenShareExcesses,
  qualityReportSchema,
} from './screen-share-quality.js';

const p720 = { width: 1280, height: 720, fps: 30 };
const p1080 = { width: 1920, height: 1080, fps: 30 };
const p1080_60 = { width: 1920, height: 1080, fps: 60 };
const p1440_60 = { width: 2560, height: 1440, fps: 60 };

describe('screenShareBitrate', () => {
  it('VP9 keeps the ones measured in October', () => {
    expect(screenShareBitrate(p720, 'vp9')).toBe(3_000_000);
    expect(screenShareBitrate(p1080, 'vp9')).toBe(4_500_000);
    expect(screenShareBitrate(p1080_60, 'vp9')).toBe(7_000_000);
  });

  it('1440p60 (Pro and Tier 2, 0.0.18): 12 Mbps with hardware and 9 with VP9', () => {
    expect(screenShareBitrate(p1440_60, 'h264')).toBe(12_000_000);
    expect(screenShareBitrate(p1440_60, 'av1')).toBe(12_000_000);
    // VP9, three quarters of H.264, like 720p30 and 1080p30.
    expect(screenShareBitrate(p1440_60, 'vp9')).toBe(9_000_000);
    // 1440p at 30 fps is not offered; if it comes, 1080p60's.
    expect(screenShareBitrate({ ...p1440_60, fps: 30 }, 'h264')).toBe(8_000_000);
    expect(screenShareBitrate({ ...p1440_60, fps: 30 }, 'vp9')).toBe(7_000_000);
  });

  it('H.264 gets more, because it compresses less', () => {
    expect(screenShareBitrate(p720, 'h264')).toBe(4_000_000);
    expect(screenShareBitrate(p1080, 'h264')).toBe(6_000_000);
    expect(screenShareBitrate(p1080_60, 'h264')).toBe(8_000_000);
    for (const quality of [p720, p1080, p1080_60, p1440_60]) {
      expect(screenShareBitrate(quality, 'h264')).toBeGreaterThan(
        screenShareBitrate(quality, 'vp9'),
      );
    }
  });

  it('AV1 gets the same caps as H.264: it gains quality, not savings', () => {
    for (const quality of [p720, p1080, p1080_60, p1440_60]) {
      expect(screenShareBitrate(quality, 'av1')).toBe(screenShareBitrate(quality, 'h264'));
    }
  });
});

describe('excesosDePantalla: what is measured against what is allowed', () => {
  it('exactly what the plan asks for is not an excess', () => {
    expect(screenShareExcesses({ ...p720, bitrate: 4_000_000 }, p720)).toEqual([]);
    expect(screenShareExcesses({ ...p1080_60, bitrate: 8_000_000 }, p1080_60)).toEqual([]);
  });

  it('with margin: 10 % more side, 20 % more fps and 30 % more bitrate pass', () => {
    expect(exceedsSize({ width: 1408, height: 792 }, p720)).toBe(false);
    expect(exceedsSize({ width: 1409, height: 720 }, p720)).toBe(true);
    expect(exceedsSize({ width: 1280, height: 793 }, p720)).toBe(true);
    expect(screenShareExcesses({ ...p720, fps: 36, bitrate: 0 }, p720)).toEqual([]);
    expect(screenShareExcesses({ ...p720, fps: 36.5, bitrate: 0 }, p720)).toEqual(['fps']);
    expect(maxScreenShareBitrate(p720)).toBe(5_200_000);
    expect(screenShareExcesses({ ...p720, bitrate: 5_200_000 }, p720)).toEqual([]);
    expect(screenShareExcesses({ ...p720, bitrate: 5_300_000 }, p720)).toEqual(['bitrate']);
  });

  it('the crack (1080p at 60 fps and 8 Mbps) on a free plan goes over in everything', () => {
    expect(screenShareExcesses({ ...p1080_60, bitrate: 8_000_000 }, p720)).toEqual([
      'resolution',
      'fps',
      'bitrate',
    ]);
  });

  it('a vertical window or an ultrawide monitor scaled to the plan do not count', () => {
    // A tall window fitted in 720p and a 21:9 fitted in 1280 wide.
    expect(exceedsSize({ width: 405, height: 720 }, p720)).toBe(false);
    expect(exceedsSize({ width: 720, height: 1280 }, p720)).toBe(false);
    expect(exceedsSize({ width: 1280, height: 536 }, p720)).toBe(false);
    // The same unscaled, no: 1440 high goes over 792.
    expect(exceedsSize({ width: 3440, height: 1440 }, p720)).toBe(true);
  });

  it('a Pro at 1080p60 is within theirs, but not the free plan', () => {
    const measurement = { width: 1920, height: 1080, fps: 59.4, bitrate: 7_600_000 };
    expect(screenShareExcesses(measurement, p1080_60)).toEqual([]);
    expect(screenShareExcesses(measurement, LOWEST_SCREEN_SHARE_QUALITY)).toEqual([
      'resolution',
      'fps',
      'bitrate',
    ]);
    // With 1080p30, only the fps: 7.6 Mbps fit in 1080p30's 7.8.
    expect(screenShareExcesses(measurement, p1080)).toEqual(['fps']);
  });

  it('a Pro at 1440p60 and 12 Mbps is within theirs (0.0.18), with their margins', () => {
    const measurement = { width: 2560, height: 1440, fps: 59.6, bitrate: 12_000_000 };
    expect(screenShareExcesses(measurement, p1440_60)).toEqual([]);
    expect(maxScreenShareBitrate(p1440_60)).toBe(15_600_000);
    expect(screenShareExcesses({ ...measurement, bitrate: 15_600_000 }, p1440_60)).toEqual([]);
    expect(screenShareExcesses({ ...measurement, bitrate: 15_700_000 }, p1440_60)).toEqual([
      'bitrate',
    ]);
    // Up to 2816 × 1584; a 4K, no.
    expect(exceedsSize({ width: 2816, height: 1584 }, p1440_60)).toBe(false);
    expect(exceedsSize({ width: 3840, height: 2160 }, p1440_60)).toBe(true);
    // A 3440 × 1440 ultrawide fitted in 2560 wide fits.
    expect(exceedsSize({ width: 2560, height: 1072 }, p1440_60)).toBe(false);
    // The same with 1080p60 (Plus and Tier 1) goes over in resolution and bitrate, not fps.
    expect(screenShareExcesses(measurement, p1080_60)).toEqual(['resolution', 'bitrate']);
  });

  it('a Plus at 1080p60 (0.0.18) does not go over; a free one at 1080p60 does, and clearly', () => {
    const measurement = { width: 1920, height: 1080, fps: 59.8, bitrate: 8_000_000 };
    expect(screenShareExcesses(measurement, p1080_60)).toEqual([]);
    const forFree = screenShareExcesses(measurement, LOWEST_SCREEN_SHARE_QUALITY);
    expect(forFree).toEqual(['resolution', 'fps', 'bitrate']);
    expect(isClearExcess(forFree)).toBe(true);
  });
});

describe('isClearExcess', () => {
  it('resolution and fps are clear; bitrate alone, no', () => {
    expect(isClearExcess(['resolution'])).toBe(true);
    expect(isClearExcess(['fps'])).toBe(true);
    expect(isClearExcess(['fps', 'bitrate'])).toBe(true);
    expect(isClearExcess(['bitrate'])).toBe(false);
    expect(isClearExcess([])).toBe(false);
  });
});

describe('qualityReportSchema', () => {
  const valid = {
    userId: '123',
    measurement: { width: 1920, height: 1080, fps: 60, bitrate: 8_000_000, seconds: 20 },
  };

  it('accepts a real measurement', () => {
    expect(qualityReportSchema.safeParse(valid).success).toBe(true);
  });

  it('rejects what cannot be measured and anything extra', () => {
    for (const measurement of [
      { ...valid.measurement, width: 0 },
      { ...valid.measurement, height: 9000 },
      { ...valid.measurement, width: 1920.5 },
      { ...valid.measurement, fps: 500 },
      { ...valid.measurement, bitrate: -1 },
      { ...valid.measurement, seconds: 2 },
      { ...valid.measurement, extra: true },
    ]) {
      expect(qualityReportSchema.safeParse({ ...valid, measurement: measurement }).success).toBe(
        false,
      );
    }
    expect(qualityReportSchema.safeParse({ ...valid, userId: 'ana' }).success).toBe(false);
    expect(qualityReportSchema.safeParse({ ...valid, otro: 1 }).success).toBe(false);
  });

  it('without `source` (a 0.0.17 client) it is a screen share; with it, screen share or camera', () => {
    expect(qualityReportSchema.parse(valid).source).toBe('screen');
    expect(qualityReportSchema.parse({ ...valid, source: 'camera' }).source).toBe('camera');
    expect(qualityReportSchema.parse({ ...valid, source: 'screen' }).source).toBe('screen');
    // The Spanish values of the 0.0.20 and 0.0.21 webs, no longer (0.0.23).
    expect(qualityReportSchema.safeParse({ ...valid, source: 'pantalla' }).success).toBe(false);
    expect(qualityReportSchema.safeParse({ ...valid, source: 'microfono' }).success).toBe(false);
    expect(qualityReportSchema.safeParse({ ...valid, source: null }).success).toBe(false);
  });
});
