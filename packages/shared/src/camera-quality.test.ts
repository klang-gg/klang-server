import { describe, expect, it } from 'vitest';

import {
  LOWEST_CAMERA_QUALITY,
  cameraBitrate,
  maxCameraBitrate,
  exceedsCameraSize,
  cameraExcesses,
} from './camera-quality.js';
import { getEntitlements } from './entitlements.js';
import { isClearExcess } from './screen-share-quality.js';

const p720 = { width: 1280, height: 720, fps: 30 };
const p1080 = { width: 1920, height: 1080, fps: 30 };

describe('bitrateDeCamara: the livekit-client VP8 presets', () => {
  it('720p30, 1.7 Mbps; 1080p30, 3 Mbps', () => {
    expect(cameraBitrate(p720)).toBe(1_700_000);
    expect(cameraBitrate(p1080)).toBe(3_000_000);
  });

  it('with the margin, 720p30 allows 2.21 Mbps and 1080p30, 3.9', () => {
    expect(maxCameraBitrate(p720)).toBeCloseTo(2_210_000);
    expect(maxCameraBitrate(p1080)).toBeCloseTo(3_900_000);
  });
});

describe('the camera each plan allows (getEntitlements)', () => {
  it('in a DM or a group (no tier) the plan decides: 720p30, and 1080p30 with Pro', () => {
    // The camera only exists in DMs and groups (docs/00), which have no tier (docs/05).
    expect(getEntitlements(null, 'free').maxCameraQuality).toEqual(p720);
    expect(getEntitlements(null, 'plus').maxCameraQuality).toEqual(p720);
    expect(getEntitlements(null, 'pro').maxCameraQuality).toEqual({
      width: 1920,
      height: 1080,
      fps: 30,
    });
    expect(LOWEST_CAMERA_QUALITY).toEqual(p720);
  });
});

describe('excesosDeCamara: what is measured against what is allowed', () => {
  it('a normal camera at 720p30 and 1.7 Mbps is not an excess', () => {
    expect(cameraExcesses({ ...p720, fps: 29.9, bitrate: 1_700_000 }, p720)).toEqual([]);
  });

  it('with margin: 10 % on the side, 20 % on fps and 30 % on bitrate pass', () => {
    expect(exceedsCameraSize({ width: 1408, height: 792 }, p720)).toBe(false);
    expect(exceedsCameraSize({ width: 1409, height: 720 }, p720)).toBe(true);
    expect(cameraExcesses({ ...p720, fps: 36, bitrate: 0 }, p720)).toEqual([]);
    expect(cameraExcesses({ ...p720, fps: 36.5, bitrate: 0 }, p720)).toEqual(['fps']);
    expect(cameraExcesses({ ...p720, bitrate: 2_200_000 }, p720)).toEqual([]);
    expect(cameraExcesses({ ...p720, bitrate: 2_300_000 }, p720)).toEqual(['bitrate']);
  });

  it('a 4:3 webcam (1280 × 960 or 960 × 720) or a vertical one fits in 720p; a 1080p does not', () => {
    expect(exceedsCameraSize({ width: 1280, height: 960 }, p720)).toBe(false);
    expect(exceedsCameraSize({ width: 960, height: 720 }, p720)).toBe(false);
    expect(exceedsCameraSize({ width: 720, height: 1280 }, p720)).toBe(false);
    expect(exceedsCameraSize({ width: 1408, height: 1056 }, p720)).toBe(false);
    expect(exceedsCameraSize({ width: 1408, height: 1057 }, p720)).toBe(true);
    expect(exceedsCameraSize({ width: 1920, height: 1080 }, p720)).toBe(true);
    expect(exceedsCameraSize({ width: 1440, height: 1080 }, p720)).toBe(true);
  });

  it('the Klangcord crack on the camera: 8 Mbps at the usual resolution is only bitrate', () => {
    const measurement = { ...p720, fps: 30, bitrate: 6_500_000 };
    const excesses = cameraExcesses(measurement, p720);
    expect(excesses).toEqual(['bitrate']);
    // Only bitrate is not clear: a single viewer is not enough (docs/05).
    expect(isClearExcess(excesses)).toBe(false);
  });

  it('a camera forced to 1080p60 goes over in everything, and it is clear', () => {
    const excesses = cameraExcesses({ ...p1080, fps: 59.5, bitrate: 6_000_000 }, p720);
    expect(excesses).toEqual(['resolution', 'fps', 'bitrate']);
    expect(isClearExcess(excesses)).toBe(true);
  });

  it('with 1080p30 allowed (Tier 2), a camera at 1080p30 and 3 Mbps is within', () => {
    expect(cameraExcesses({ ...p1080, fps: 29.8, bitrate: 3_000_000 }, p1080)).toEqual([]);
    expect(cameraExcesses({ ...p1080, fps: 29.8, bitrate: 3_000_000 }, p720)).toEqual([
      'resolution',
      'bitrate',
    ]);
  });
});
