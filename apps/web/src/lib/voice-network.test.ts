import { describe, expect, it } from 'vitest';

import {
  networkQuality,
  receivedLayer,
  mediaDetails,
  isHardwareImplementation,
  sampleFrom,
  codecDisplayName,
  summarize,
  routeKind,
  type VideoFlow,
  type NetworkSample,
  type VideoReception,
  type NetworkRoute,
} from './voice-network.js';

/** The expected values, typed so that renaming their fields reaches these literals too. */
const sample = (expected: NetworkSample) => expected;
const videoFlow = (expected: VideoFlow) => expected;
const partialVideoFlow = (expected: Partial<VideoFlow>) => expected;
const reception = (expected: VideoReception) => expected;
const route = (expected: NetworkRoute) => expected;

describe('sampleFrom', () => {
  it('the ping is the one of the candidate pair the transport says', () => {
    const result = sampleFrom(
      [
        { type: 'transport', selectedCandidatePairId: 'B' },
        {
          type: 'candidate-pair',
          id: 'A',
          nominated: true,
          state: 'succeeded',
          currentRoundTripTime: 0.5,
        },
        { type: 'candidate-pair', id: 'B', state: 'succeeded', currentRoundTripTime: 0.0193 },
        { type: 'outbound-rtp', kind: 'audio', packetsSent: 900 },
        { type: 'outbound-rtp', kind: 'video', packetsSent: 5000 },
        { type: 'remote-inbound-rtp', kind: 'audio', packetsLost: 4, roundTripTime: 0.04 },
      ],
      10,
    );
    expect(result).toEqual(sample({ t: 10, rtt: 19, sent: 900, lost: 4 }));
  });

  it('without transport, the nominated one that worked; without a pair, the RTCP RTT', () => {
    expect(
      sampleFrom(
        [
          { type: 'candidate-pair', id: 'A', state: 'failed', currentRoundTripTime: 1 },
          {
            type: 'candidate-pair',
            id: 'B',
            nominated: true,
            state: 'succeeded',
            currentRoundTripTime: 0.031,
          },
        ],
        0,
      ).rtt,
    ).toBe(31);
    expect(
      sampleFrom([{ type: 'remote-inbound-rtp', kind: 'audio', roundTripTime: 0.0425 }], 0).rtt,
    ).toBe(43);
  });

  it('with nothing to measure (still connecting), everything null', () => {
    expect(sampleFrom([], 5)).toEqual(sample({ t: 5, rtt: null, sent: null, lost: null }));
  });
});

const m = (
  t: number,
  rtt: number | null,
  sent: number | null,
  lost: number | null,
): NetworkSample => ({
  t,
  rtt,
  sent,
  lost,
});

describe('resumir', () => {
  it('average and last latency, without counting the ones not measured', () => {
    const summary = summarize([m(0, 20, null, null), m(1, null, null, null), m(2, 30, null, null)]);
    expect(summary.average).toBe(25);
    expect(summary.last).toBe(30);
  });

  it('the loss is that of the whole window, with the counters at the start and at the end', () => {
    const summary = summarize([m(0, 20, 1000, 10), m(1, 20, 1500, 12), m(2, 20, 2000, 30)]);
    // 20 lost out of 1000 sent in the window.
    expect(summary.loss).toBeCloseTo(2);
  });

  it('without sending anything (muted), there is no loss to give', () => {
    expect(summarize([m(0, 20, 500, 3), m(1, 20, 500, 3)]).loss).toBeNull();
    expect(summarize([m(0, 20, 500, 3)]).loss).toBeNull();
    expect(summarize([]).loss).toBeNull();
    expect(summarize([]).average).toBeNull();
  });

  it('if the counters go backwards (new track on reconnecting), nothing is made up', () => {
    expect(summarize([m(0, 20, 5000, 50), m(1, 20, 100, 0)]).loss).toBeNull();
  });
});

describe('networkQuality', () => {
  it('the LiveKit one rules if there is one', () => {
    expect(networkQuality('excellent', 400)).toBe('good');
    expect(networkQuality('good', null)).toBe('good');
    expect(networkQuality('poor', 10)).toBe('fair');
    expect(networkQuality('lost', 10)).toBe('poor');
  });

  it('otherwise, by the ping', () => {
    expect(networkQuality('unknown', 40)).toBe('good');
    expect(networkQuality(null, 200)).toBe('fair');
    expect(networkQuality(null, 450)).toBe('poor');
    expect(networkQuality(null, null)).toBe('unknown');
  });
});

describe('mediaDetails', () => {
  const codecs = [
    {
      type: 'codec',
      id: 'C1',
      mimeType: 'video/H264',
      sdpFmtpLine:
        'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640032;x-google-start-bitrate=7200',
    },
    { type: 'codec', id: 'C2', mimeType: 'video/VP8' },
    { type: 'codec', id: 'C3', mimeType: 'audio/opus' },
    { type: 'codec', id: 'C4', mimeType: 'video/VP9' },
  ];
  const routeLines = [
    { type: 'transport', selectedCandidatePairId: 'P' },
    { type: 'candidate-pair', id: 'P', localCandidateId: 'L', state: 'succeeded' },
    { type: 'local-candidate', id: 'L', candidateType: 'host', protocol: 'udp' },
  ];
  const before = [
    {
      type: 'outbound-rtp',
      id: 'V1',
      kind: 'video',
      codecId: 'C1',
      bytesSent: 1_000_000,
      timestamp: 1_000,
      framesEncoded: 100,
      totalEncodeTime: 0.5,
      qpSum: 3_000,
    },
    {
      type: 'outbound-rtp',
      id: 'V2',
      kind: 'video',
      codecId: 'C2',
      bytesSent: 0,
      timestamp: 1_000,
    },
    {
      type: 'outbound-rtp',
      id: 'A1',
      kind: 'audio',
      codecId: 'C3',
      bytesSent: 10_000,
      timestamp: 1_000,
    },
    {
      type: 'inbound-rtp',
      id: 'R1',
      kind: 'video',
      codecId: 'C4',
      bytesReceived: 0,
      timestamp: 1_000,
      framesReceived: 100,
      framesDecoded: 98,
      jitterBufferDelay: 4,
      jitterBufferEmittedCount: 98,
    },
  ];
  const now = [
    ...codecs,
    ...routeLines,
    {
      type: 'outbound-rtp',
      id: 'V1',
      kind: 'video',
      codecId: 'C1',
      bytesSent: 2_500_000,
      timestamp: 3_000,
      frameWidth: 1920,
      frameHeight: 1080,
      framesPerSecond: 59.7,
      encoderImplementation: 'MediaFoundationVideoEncodeAccelerator',
      powerEfficientEncoder: true,
      qualityLimitationReason: 'none',
      qualityLimitationDurations: { none: 2, cpu: 0, bandwidth: 0, other: 0 },
      mediaSourceId: 'S1',
      framesEncoded: 220,
      totalEncodeTime: 0.86,
      targetBitrate: 6_500_000,
      qpSum: 7_680,
      scalabilityMode: 'L1T1',
      qualityLimitationResolutionChanges: 0,
      keyFramesEncoded: 2,
      hugeFramesSent: 1,
    },
    {
      type: 'media-source',
      id: 'S1',
      kind: 'video',
      width: 2560,
      height: 1440,
      framesPerSecond: 60,
    },
    // The backup (VP8), stopped: it is not the one that counts.
    {
      type: 'outbound-rtp',
      id: 'V2',
      kind: 'video',
      codecId: 'C2',
      bytesSent: 0,
      timestamp: 3_000,
    },
    {
      type: 'outbound-rtp',
      id: 'A1',
      kind: 'audio',
      codecId: 'C3',
      bytesSent: 26_000,
      timestamp: 3_000,
    },
    {
      type: 'inbound-rtp',
      id: 'R1',
      kind: 'video',
      codecId: 'C4',
      bytesReceived: 750_000,
      timestamp: 3_000,
      frameWidth: 1280,
      frameHeight: 720,
      framesPerSecond: 30,
      decoderImplementation: 'libvpx',
      framesReceived: 220,
      framesDecoded: 216,
      framesDropped: 3,
      freezeCount: 2,
      totalFreezesDuration: 1.34,
      jitterBufferDelay: 9.9,
      jitterBufferEmittedCount: 216,
      pliCount: 4,
      nackCount: 12,
    },
  ];

  it('the codec, whether it runs on hardware, the resolution, the fps and the real kbps', () => {
    const media = mediaDetails(now, before);
    expect(media.videoOut).toEqual(
      videoFlow({
        codec: 'H264',
        // The negotiated profile (High), without the startup part.
        params: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640032',
        // (7680 − 3000) of QP over 120 frames.
        averageQp: 39,
        scalability: 'L1T1',
        resolutionChanges: 0,
        keyFrames: 2,
        hugeFrames: 1,
        implementation: 'MediaFoundationVideoEncodeAccelerator',
        hardware: true,
        width: 1920,
        height: 1080,
        fps: 60,
        kbps: 6000,
        limitation: 'none',
        source: { width: 2560, height: 1440, fps: 60 },
        // (0.86 − 0.5) s over 120 frames: 3 ms each.
        msPerFrame: 3,
        targetKbps: 6500,
        durations: { none: 2, cpu: 0, bandwidth: 0, other: 0 },
        reception: null,
      }),
    );
    expect(media.videoIn).toMatchObject(
      partialVideoFlow({
        codec: 'VP9',
        hardware: false,
        kbps: 3000,
        fps: 30,
        params: null,
        averageQp: null,
      }),
    );
    // How it reaches the viewer: 60 fps received and 59 decoded in 2 s, 50 ms of buffer per
    // frame in this window, and the cumulative freezes.
    expect(media.videoIn?.reception).toEqual(
      reception({
        receivedFps: 60,
        decodedFps: 59,
        dropped: 3,
        freezes: 2,
        frozenSeconds: 1.3,
        jitterMs: 50,
        pli: 4,
        nack: 12,
      }),
    );
    expect(media.videoOut?.reception).toBeNull();
    expect(media.audioOut).toEqual({ codec: 'opus', kbps: 64 });
    expect(media.audioIn).toBeNull();
    expect(media.route).toEqual(
      route({ type: 'host', protocol: 'udp', relayProtocol: null, rttMs: null }),
    );
  });

  it('what goes out of the microphone does not count the screen sound', () => {
    const withScreen = [
      ...now.map((l) => (l.id === 'A1' ? { ...l, mediaSourceId: 'M1' } : l)),
      { type: 'media-source', id: 'M1', kind: 'audio', trackIdentifier: 'micro' },
      { type: 'media-source', id: 'M2', kind: 'audio', trackIdentifier: 'pantalla' },
      {
        type: 'outbound-rtp',
        id: 'A2',
        kind: 'audio',
        codecId: 'C3',
        mediaSourceId: 'M2',
        bytesSent: 64_000,
        timestamp: 3_000,
      },
    ];
    const previous = [
      ...before,
      { type: 'outbound-rtp', id: 'A2', kind: 'audio', bytesSent: 32_000, timestamp: 1_000 },
    ];
    expect(mediaDetails(withScreen, previous, 'micro').audioOut).toEqual({
      codec: 'opus',
      kbps: 64,
    });
    expect(mediaDetails(withScreen, previous).audioOut?.kbps).toBe(192);
  });

  it('without a previous reading there are no kbps, but the rest is there', () => {
    const media = mediaDetails(now, null);
    expect(media.videoOut?.codec).toBe('H264');
    expect(media.videoOut?.kbps).toBeNull();
  });

  it('through a TURN relay it says how it is reached', () => {
    const media = mediaDetails(
      [
        { type: 'transport', selectedCandidatePairId: 'P' },
        { type: 'candidate-pair', id: 'P', localCandidateId: 'L' },
        {
          type: 'local-candidate',
          id: 'L',
          candidateType: 'relay',
          protocol: 'udp',
          relayProtocol: 'tls',
        },
      ],
      null,
    );
    expect(media.route).toEqual(
      route({ type: 'relay', protocol: 'udp', relayProtocol: 'tls', rttMs: null }),
    );
    expect(routeKind(media.route)).toBe('relay');
  });
});

describe('receivedLayer', () => {
  it('the high one if it reaches the screen height; otherwise, a low one', () => {
    expect(receivedLayer(1080, 1080)).toBe('high');
    expect(receivedLayer(540, 1080)).toBe('low');
    expect(receivedLayer(null, 1080)).toBeNull();
  });
});

describe('isHardwareImplementation', () => {
  it('by the name Chrome gives', () => {
    expect(isHardwareImplementation('libvpx')).toBe(false);
    expect(isHardwareImplementation('OpenH264')).toBe(false);
    expect(isHardwareImplementation('MediaFoundationVideoEncodeAccelerator')).toBe(true);
    expect(isHardwareImplementation('ExternalDecoder (D3D11VideoDecoder)')).toBe(true);
    expect(isHardwareImplementation('SimulcastEncoderAdapter')).toBeNull();
    expect(isHardwareImplementation(null)).toBeNull();
  });
});

describe('routeKind', () => {
  it('direct UDP, TCP or unknown', () => {
    expect(routeKind({ type: 'srflx', protocol: 'udp', relayProtocol: null, rttMs: 20 })).toBe(
      'udp',
    );
    expect(routeKind({ type: 'host', protocol: 'tcp', relayProtocol: null, rttMs: 20 })).toBe(
      'tcp',
    );
    expect(routeKind(null)).toBe('unknown');
  });
});

describe('codecDisplayName', () => {
  it('as it is written', () => {
    expect(codecDisplayName('H264')).toBe('H.264');
    expect(codecDisplayName('opus')).toBe('Opus');
    expect(codecDisplayName('VP9')).toBe('VP9');
    expect(codecDisplayName(null)).toBeNull();
  });
});
