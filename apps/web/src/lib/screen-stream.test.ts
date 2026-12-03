import { describe, expect, it } from 'vitest';

import {
  READINGS_FOR_DETAIL,
  READINGS_FOR_MOTION,
  modeSettings,
  qualityForCapture,
  lowLayer,
  encodesInSoftware,
  hardwareH264Codecs,
  classifyReading,
  chooseCodec,
  isGameWindow,
  initialMode,
  publishOptions,
  h264Profile,
  h264ProfilesToOffer,
  nextMode,
  type CodecCapability,
  type EncodingCapabilities,
  type ChosenCodec,
  type ModeState,
  type SendReading,
  type PublishOptions,
} from './screen-stream.js';

const HARDWARE: CodecCapability = { supported: true, powerEfficient: true };
const SOFTWARE: CodecCapability = { supported: true, powerEfficient: false };

/** The expected results, typed so that renaming their fields reaches these literals too. */
const chosen = (expected: ChosenCodec) => expected;
const publishing = (expected: Partial<PublishOptions>) => expected;

describe('chooseCodec', () => {
  it('AV1 if it runs on hardware and the browser keeps resolution and fps (Chrome 154)', () => {
    expect(
      chooseCodec({ h264: HARDWARE, vp9: SOFTWARE, av1: HARDWARE, keepsResolutionAndFps: true }),
    ).toEqual(chosen({ codec: 'av1', hardware: true }));
  });

  it('without keeping resolution and fps (Electron 38 or older), H.264: AV1 in one layer would drop to 720p', () => {
    expect(
      chooseCodec({ h264: HARDWARE, vp9: SOFTWARE, av1: HARDWARE, keepsResolutionAndFps: false })
        .codec,
    ).toBe('h264');
    expect(chooseCodec({ h264: HARDWARE, vp9: SOFTWARE, av1: HARDWARE }).codec).toBe('h264');
  });

  it('AV1 in software, never', () => {
    expect(
      chooseCodec({ h264: HARDWARE, vp9: SOFTWARE, av1: SOFTWARE, keepsResolutionAndFps: true })
        .codec,
    ).toBe('h264');
    expect(
      chooseCodec({ h264: SOFTWARE, vp9: SOFTWARE, av1: SOFTWARE, keepsResolutionAndFps: true })
        .codec,
    ).toBe('vp9');
  });

  it('H.264 if it runs on hardware', () => {
    expect(chooseCodec({ h264: HARDWARE, vp9: SOFTWARE, av1: SOFTWARE })).toEqual(
      chosen({ codec: 'h264', hardware: true }),
    );
  });

  it('skips the ones already seen to end up in software in this browser', () => {
    const all: EncodingCapabilities = {
      h264: HARDWARE,
      vp9: SOFTWARE,
      av1: HARDWARE,
      keepsResolutionAndFps: true,
    };
    expect(chooseCodec(all, new Set(['av1'])).codec).toBe('h264');
    expect(chooseCodec(all, new Set(['av1', 'h264'])).codec).toBe('vp9');
    expect(
      chooseCodec({ h264: HARDWARE, vp9: SOFTWARE, av1: SOFTWARE }, new Set(['h264'])).codec,
    ).toBe('vp9');
  });

  it('VP9 if H.264 would be in software', () => {
    expect(chooseCodec({ h264: SOFTWARE, vp9: SOFTWARE, av1: SOFTWARE })).toEqual(
      chosen({ codec: 'vp9', hardware: false }),
    );
  });

  it('VP9 if it could not be asked (Firefox, an old browser)', () => {
    expect(chooseCodec({ h264: null, vp9: null, av1: null }).codec).toBe('vp9');
  });

  it('AV1 on hardware without H.264 on hardware, too (if it keeps resolution and fps)', () => {
    expect(
      chooseCodec({ h264: SOFTWARE, vp9: SOFTWARE, av1: HARDWARE, keepsResolutionAndFps: true })
        .codec,
    ).toBe('av1');
  });

  it('end-to-end encrypted, always H.264: without backup, everyone watching has to decode it', () => {
    const encrypted: Parameters<typeof chooseCodec>[2] = { encrypted: true };
    // Even if the GPU does AV1 and the browser keeps resolution and fps.
    expect(
      chooseCodec(
        { h264: HARDWARE, vp9: SOFTWARE, av1: HARDWARE, keepsResolutionAndFps: true },
        new Set(),
        encrypted,
      ),
    ).toEqual(chosen({ codec: 'h264', hardware: true }));
    // Without H.264 on hardware, in software (OpenH264), and not VP9.
    expect(chooseCodec({ h264: SOFTWARE, vp9: SOFTWARE, av1: null }, new Set(), encrypted)).toEqual(
      chosen({ codec: 'h264', hardware: false }),
    );
    expect(chooseCodec({ h264: null, vp9: null, av1: null }, new Set(), encrypted).codec).toBe(
      'h264',
    );
    // Already seen to end up in software: there's no other to move to.
    expect(
      chooseCodec(
        { h264: HARDWARE, vp9: SOFTWARE, av1: HARDWARE },
        new Set(['h264', 'av1']),
        encrypted,
      ).codec,
    ).toBe('h264');
  });
});

describe('h264ProfilesToOffer', () => {
  it('High if there is one, with the level each encoder announces', () => {
    expect(h264ProfilesToOffer(['42001f', '4d001f', '640032'])).toEqual(['640032']);
    expect(h264ProfilesToOffer(['42001F', '640020'])).toEqual(['640020']);
  });

  it('otherwise, Main; otherwise, Baseline', () => {
    expect(h264ProfilesToOffer(['42001f', '4d001f'])).toEqual(['4d001f']);
    expect(h264ProfilesToOffer(['42001f'])).toEqual(['42001f']);
  });

  it('without hardware profiles, none', () => {
    expect(h264ProfilesToOffer([])).toEqual([]);
    expect(h264ProfilesToOffer(['f4001f'])).toEqual([]);
  });
});

describe('publishOptions', () => {
  const p1080_60 = { width: 1920, height: 1080, fps: 60 };

  it('AV1: simulcast in L1T1 (on the GPU) and a single layer, with an H.264 backup', () => {
    expect(publishOptions('av1', p1080_60)).toEqual(
      publishing({
        videoCodec: 'av1',
        backupCodec: 'h264',
        simulcast: true,
        lowLayer: null,
        scalabilityMode: 'L1T1',
      }),
    );
  });

  it('H.264: with the low layer and a VP8 backup', () => {
    const options = publishOptions('h264', p1080_60);
    expect(options).toMatchObject(
      publishing({ simulcast: true, backupCodec: 'vp8', scalabilityMode: null }),
    );
    expect(options.lowLayer?.height).toBe(540);
  });

  it('VP9: one quality with temporal layers', () => {
    expect(publishOptions('vp9', p1080_60)).toMatchObject(
      publishing({ simulcast: false, lowLayer: null, scalabilityMode: 'L1T3' }),
    );
  });

  it('encrypted: H.264 with its low layer and no backup (livekit-client would not encrypt it)', () => {
    for (const codec of ['av1', 'h264', 'vp9'] as const) {
      const options = publishOptions(codec, p1080_60, { encrypted: true });
      expect(options).toMatchObject(
        publishing({
          videoCodec: 'h264',
          backupCodec: null,
          simulcast: true,
          scalabilityMode: null,
        }),
      );
      expect(options.lowLayer?.height).toBe(540);
    }
    expect(
      publishOptions('h264', { width: 1280, height: 720, fps: 30 }, { encrypted: true }).lowLayer
        ?.height,
    ).toBe(360);
    expect(
      publishOptions('h264', { width: 2560, height: 1440, fps: 60 }, { encrypted: true }).lowLayer,
    ).toEqual({ width: 1280, height: 720, fps: 30, bitrate: 2_000_000 });
  });
});

describe('qualityForCapture', () => {
  const p1440_60 = { width: 2560, height: 1440, fps: 60 };
  const p1080_60 = { width: 1920, height: 1080, fps: 60 };

  it('a screen of 1440p or more (scaled to 1440p) stays at the chosen one', () => {
    expect(qualityForCapture(p1440_60, { width: 2560, height: 1440 })).toEqual(p1440_60);
    // A 3440 × 1440 ultrawide, fitted into 2560 wide.
    expect(qualityForCapture(p1440_60, { width: 2560, height: 1072 })).toEqual(p1440_60);
  });

  it('a Pro with a 1080p screen encodes as 1080p60 (8 Mbps, not 12)', () => {
    expect(qualityForCapture(p1440_60, { width: 1920, height: 1080 })).toEqual(p1080_60);
    // A 1366 × 768 laptop has more pixels than 720p: it counts as 1080p.
    expect(qualityForCapture(p1440_60, { width: 1366, height: 768 })).toEqual(p1080_60);
    expect(qualityForCapture(p1440_60, { width: 1280, height: 720 })).toEqual({
      width: 1280,
      height: 720,
      fps: 60,
    });
  });

  it('never goes above the chosen one, and without a size it stays at it', () => {
    expect(qualityForCapture(p1080_60, { width: 2560, height: 1440 })).toEqual(p1080_60);
    expect(qualityForCapture(p1440_60, {})).toEqual(p1440_60);
    expect(qualityForCapture(p1440_60, { width: 0, height: 0 })).toEqual(p1440_60);
  });
});

describe('modeSettings', () => {
  it('detail: resolution rules', () => {
    expect(modeSettings('detail')).toEqual({
      contentHint: 'motion',
      degradationPreference: 'maintain-resolution',
    });
  });

  it('motion: balanced', () => {
    expect(modeSettings('motion')).toEqual({
      contentHint: 'motion',
      degradationPreference: 'balanced',
    });
  });

  it('with AV1 (a single layer), in motion neither the resolution nor the fps are lowered', () => {
    expect(modeSettings('motion', 'av1').degradationPreference).toBe(
      'maintain-framerate-and-resolution',
    );
    expect(modeSettings('detail', 'av1').degradationPreference).toBe('maintain-resolution');
    expect(modeSettings('motion', 'h264').degradationPreference).toBe('balanced');
  });

  it('the contentHint does not change with the mode: changing it live rebuilds the encoder', () => {
    expect(modeSettings('detail').contentHint).toBe(modeSettings('motion').contentHint);
  });
});

describe('initialMode', () => {
  const game = { name: 'VALORANT', executable: 'VALORANT-Win64-Shipping.exe' };

  it('the window of the game being played: motion', () => {
    expect(initialMode({ game, source: { name: 'VALORANT  ', type: 'window' } })).toBe('motion');
  });

  it('the whole screen with a game open: motion', () => {
    expect(initialMode({ game, source: { name: 'Pantalla 1', type: 'screen' } })).toBe('motion');
  });

  it('another window, even with a game open: detail', () => {
    expect(
      initialMode({
        game,
        source: { name: 'main.ts - Visual Studio Code', type: 'window' },
      }),
    ).toBe('detail');
  });

  it('without a game, or without knowing what is shared (browser): detail', () => {
    expect(initialMode({ game: null, source: { name: 'VALORANT', type: 'window' } })).toBe(
      'detail',
    );
    expect(initialMode({ game, source: null })).toBe('detail');
  });
});

describe('isGameWindow', () => {
  it('recognizes the title even if it carries more things or changes case', () => {
    const minecraft = { name: 'Minecraft', executable: 'javaw.exe' };
    expect(isGameWindow('Minecraft* 1.21.1 - Multijugador', minecraft)).toBe(true);
    expect(
      isGameWindow('Counter-Strike 2', { name: 'Counter-Strike 2', executable: 'cs2.exe' }),
    ).toBe(true);
  });

  it('does not mistake an empty title or two-letter names', () => {
    expect(isGameWindow('', { name: 'Minecraft', executable: 'javaw.exe' })).toBe(false);
    expect(isGameWindow('Gmail', { name: 'GM', executable: 'gm.exe' })).toBe(false);
  });
});

const MOTION: SendReading = { sourceFps: 30, bitrate: 3_500_000, target: 4_000_000 };
const STILL: SendReading = { sourceFps: 2, bitrate: 150_000, target: 4_000_000 };
const UNCLEAR: SendReading = { sourceFps: 15, bitrate: 1_000_000, target: 4_000_000 };

describe('clasificar', () => {
  it('almost all the fps and a lot of bitrate: motion', () => {
    expect(classifyReading(MOTION, 30)).toBe('motion');
  });

  it('few fps or almost no bitrate: still', () => {
    expect(classifyReading(STILL, 30)).toBe('still');
    // Frames that arrive but change nothing: almost nothing to encode.
    expect(classifyReading({ sourceFps: 30, bitrate: 100_000, target: 4_000_000 }, 30)).toBe(
      'still',
    );
  });

  it('in between (scrolling a page for a moment): unclear', () => {
    expect(classifyReading(UNCLEAR, 30)).toBe('unclear');
  });

  it("without the capture's count, only with the bitrate", () => {
    expect(classifyReading({ sourceFps: null, bitrate: 3_000_000, target: 4_000_000 }, 30)).toBe(
      'motion',
    );
    expect(classifyReading({ sourceFps: null, bitrate: 2_000_000, target: 4_000_000 }, 30)).toBe(
      'unclear',
    );
  });

  it('without bitrate nothing is known', () => {
    expect(classifyReading({ sourceFps: 30, bitrate: null, target: 4_000_000 }, 30)).toBe(
      'unclear',
    );
  });
});

describe('nextMode', () => {
  const run = (state: ModeState, readings: readonly SendReading[]) =>
    readings.reduce((s, r) => nextMode(s, r, 30), state);
  const detail: ModeState = { mode: 'detail', streak: 0 };
  const motion: ModeState = { mode: 'motion', streak: 0 };

  it(`switches to motion with ${String(READINGS_FOR_MOTION)} consecutive motion readings`, () => {
    expect(run(detail, Array(READINGS_FOR_MOTION - 1).fill(MOTION)).mode).toBe('detail');
    expect(run(detail, Array(READINGS_FOR_MOTION).fill(MOTION)).mode).toBe('motion');
  });

  it(`goes back to detail only after ${String(READINGS_FOR_DETAIL)} still readings: it takes longer on purpose`, () => {
    expect(run(motion, Array(READINGS_FOR_DETAIL - 1).fill(STILL)).mode).toBe('motion');
    expect(run(motion, Array(READINGS_FOR_DETAIL).fill(STILL)).mode).toBe('detail');
  });

  it('an unclear reading or one confirming the mode resets the count: it does not oscillate', () => {
    const alternating = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? MOTION : UNCLEAR));
    expect(run(detail, alternating).mode).toBe('detail');
    const pauses = Array.from({ length: 20 }, (_, i) => (i % 3 === 2 ? MOTION : STILL));
    expect(run(motion, pauses).mode).toBe('motion');
  });

  it('on switching, the count starts from zero', () => {
    expect(run(detail, Array(READINGS_FOR_MOTION).fill(MOTION))).toEqual(motion);
  });
});

describe('lowLayer', () => {
  it('with H.264, a small layer for whoever is short', () => {
    expect(lowLayer({ width: 1920, height: 1080, fps: 60 }, 'h264')).toEqual({
      width: 960,
      height: 540,
      fps: 30,
      bitrate: 1_200_000,
    });
    expect(lowLayer({ width: 1280, height: 720, fps: 30 }, 'h264')?.height).toBe(360);
  });

  it('with 1440p (0.0.18), half the height: 720p at 30 fps and 2 Mbps', () => {
    expect(lowLayer({ width: 2560, height: 1440, fps: 60 }, 'h264')).toEqual({
      width: 1280,
      height: 720,
      fps: 30,
      bitrate: 2_000_000,
    });
    expect(lowLayer({ width: 2560, height: 1440, fps: 60 }, 'av1')).toBeNull();
  });

  it('with VP9, none: it already has temporal layers', () => {
    expect(lowLayer({ width: 1920, height: 1080, fps: 60 }, 'vp9')).toBeNull();
  });

  it('with AV1, none: with two layers, LiveKit does not switch whoever does not decode AV1 to the backup', () => {
    expect(lowLayer({ width: 1920, height: 1080, fps: 60 }, 'av1')).toBeNull();
  });
});

describe('encodesInSoftware', () => {
  it('what the browser says rules', () => {
    expect(encodesInSoftware({ implementation: 'OpenH264', powerEfficient: true })).toBe(false);
    expect(encodesInSoftware({ implementation: null, powerEfficient: false })).toBe(true);
  });

  it('if it does not say, by the name: OpenH264 is software', () => {
    expect(encodesInSoftware({ implementation: 'OpenH264', powerEfficient: null })).toBe(true);
    expect(
      encodesInSoftware({
        implementation: 'MediaFoundationVideoEncodeAccelerator',
        powerEfficient: null,
      }),
    ).toBe(false);
    expect(encodesInSoftware({ implementation: null, powerEfficient: null })).toBeNull();
  });
});

describe('hardwareH264Codecs', () => {
  const codecs = [
    { mimeType: 'video/VP8', clockRate: 90000 },
    { mimeType: 'video/rtx', clockRate: 90000 },
    {
      mimeType: 'video/H264',
      clockRate: 90000,
      sdpFmtpLine: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f',
    },
    {
      mimeType: 'video/H264',
      clockRate: 90000,
      sdpFmtpLine: 'level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=42001f',
    },
    {
      mimeType: 'video/H264',
      clockRate: 90000,
      sdpFmtpLine: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
    },
    { mimeType: 'video/VP9', clockRate: 90000, sdpFmtpLine: 'profile-id=0' },
    { mimeType: 'video/red', clockRate: 90000 },
    { mimeType: 'video/ulpfec', clockRate: 90000 },
  ];

  it('only the hardware profile, with fragmentation, and the auxiliary ones', () => {
    expect(hardwareH264Codecs(codecs, ['42001F'])?.map((c) => c.sdpFmtpLine ?? c.mimeType)).toEqual(
      [
        'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f',
        'video/rtx',
        'video/red',
        'video/ulpfec',
      ],
    );
  });

  it('without a hardware profile, null', () => {
    expect(hardwareH264Codecs(codecs, [])).toBeNull();
    expect(hardwareH264Codecs(codecs, ['640c1f'])).toBeNull();
  });
});

describe('h264Profile', () => {
  it('the profile-level-id, in lowercase', () => {
    expect(h264Profile('packetization-mode=1;profile-level-id=42E01F')).toBe('42e01f');
    expect(h264Profile(undefined)).toBeNull();
  });
});
