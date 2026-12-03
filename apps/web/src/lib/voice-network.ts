/**
 * The voice network (docs/05, network indicator): the ping, the packet loss and the
 * quality, taken from WebRTC's statistics (`RTCPeerConnection.getStats()`).
 *
 * Only the pure part here, with tests: reading a statistics report, and from a series of
 * samples getting the average latency, the last one and the outgoing loss. Who samples (every
 * few seconds, only with the voice bar in view) is in `network-sampling.ts`.
 */

/** A reading of the network, at an instant. */
export interface NetworkSample {
  /** When (ms, `performance.now()` or `Date.now()`: they're only subtracted from each other). */
  readonly t: number;
  /** The round trip to the voice server, in ms, or `null` if it couldn't be measured. */
  readonly rtt: number | null;
  /** Audio packets sent since joining (cumulative, from `outbound-rtp`). */
  readonly sent: number | null;
  /**
   * Audio packets the server says didn't reach it (cumulative, from `remote-inbound-rtp`, what
   * its RTCP reports count).
   */
  readonly lost: number | null;
}

/** What's used from each line of a `getStats()` report. */
interface StatsLine {
  readonly type?: string;
  readonly kind?: string;
  readonly id?: string;
  readonly state?: string;
  readonly nominated?: boolean;
  readonly selected?: boolean;
  readonly currentRoundTripTime?: number;
  readonly roundTripTime?: number;
  readonly selectedCandidatePairId?: string;
  readonly packetsSent?: number;
  readonly packetsLost?: number;
  // The media part (detallesDeMedios).
  readonly timestamp?: number;
  readonly codecId?: string;
  readonly mimeType?: string;
  readonly sdpFmtpLine?: string;
  readonly qpSum?: number;
  readonly scalabilityMode?: string;
  readonly qualityLimitationResolutionChanges?: number;
  readonly keyFramesEncoded?: number;
  readonly hugeFramesSent?: number;
  readonly bytesSent?: number;
  readonly bytesReceived?: number;
  readonly frameWidth?: number;
  readonly frameHeight?: number;
  readonly framesPerSecond?: number;
  readonly encoderImplementation?: string;
  readonly decoderImplementation?: string;
  readonly powerEfficientEncoder?: boolean;
  readonly powerEfficientDecoder?: boolean;
  readonly qualityLimitationReason?: string;
  readonly localCandidateId?: string;
  readonly candidateType?: string;
  readonly protocol?: string;
  readonly relayProtocol?: string;
  readonly mediaSourceId?: string;
  readonly trackIdentifier?: string;
  readonly width?: number;
  readonly height?: number;
  readonly totalEncodeTime?: number;
  readonly framesEncoded?: number;
  readonly targetBitrate?: number;
  readonly qualityLimitationDurations?: Readonly<Record<string, number>>;
  readonly framesReceived?: number;
  readonly framesDecoded?: number;
  readonly framesDropped?: number;
  readonly freezeCount?: number;
  readonly totalFreezesDuration?: number;
  readonly jitterBufferDelay?: number;
  readonly jitterBufferEmittedCount?: number;
  readonly pliCount?: number;
  readonly nackCount?: number;
}

/** The candidate pair everything goes through: the one the transport says or the nominated one. */
function pairInUse(lines: readonly StatsLine[]): StatsLine | undefined {
  const pairs = lines.filter((l) => l.type === 'candidate-pair');
  const selected =
    lines.find((l) => l.type === 'transport' && l.selectedCandidatePairId)
      ?.selectedCandidatePairId ?? null;
  return (
    (selected === null ? undefined : pairs.find((p) => p.id === selected)) ??
    pairs.find((p) => p.selected === true) ??
    pairs.find((p) => p.nominated === true && p.state === 'succeeded')
  );
}

/**
 * A sample from the lines of a `getStats()` report (those of an `RTCStatsReport`, as an
 * array).
 *
 * The ping is the `currentRoundTripTime` of the candidate pair in use (the one the
 * `transport` says; if it doesn't say, the nominated one that worked): it's the real round
 * trip to the server, measured by ICE. If there's none, the `roundTripTime` of the RTCP
 * reports of the audio being sent.
 */
export function sampleFrom(lines: readonly StatsLine[], t: number): NetworkSample {
  const pair = pairInUse(lines);
  const remote = lines.find((l) => l.type === 'remote-inbound-rtp' && l.kind === 'audio');
  const outgoing = lines.filter((l) => l.type === 'outbound-rtp' && l.kind === 'audio');

  const rttSeconds = pair?.currentRoundTripTime ?? remote?.roundTripTime;
  const sent = outgoing.reduce<number | null>(
    (sum, l) => (l.packetsSent === undefined ? sum : (sum ?? 0) + l.packetsSent),
    null,
  );
  return {
    t,
    rtt: rttSeconds === undefined ? null : Math.round(rttSeconds * 1000),
    sent,
    lost: remote?.packetsLost ?? null,
  };
}

export interface NetworkSummary {
  /** The window's average latency, in ms, or `null` if there's no measurement. */
  readonly average: number | null;
  /** The last measurement, in ms. */
  readonly last: number | null;
  /**
   * Outgoing packet loss in the window, as a percentage (0-100), or `null` if nothing has
   * been sent (muted, no microphone): without sending, there's nothing to lose.
   */
  readonly loss: number | null;
}

/**
 * The average and last latency, and the outgoing loss, of a series of samples (from oldest
 * to newest). The loss is the whole window's, with the counters at the start and at the end:
 * a lone sample with one packet lost out of three can't give 33 %.
 */
export function summarize(samples: readonly NetworkSample[]): NetworkSummary {
  const rtts = samples.map((m) => m.rtt).filter((r): r is number => r !== null);
  const average =
    rtts.length === 0 ? null : Math.round(rtts.reduce((a, b) => a + b, 0) / rtts.length);
  const last = rtts.at(-1) ?? null;

  const withCounters = samples.filter((m) => m.sent !== null && m.lost !== null);
  const first = withCounters[0];
  const lastWithCounters = withCounters.at(-1);
  let loss: number | null = null;
  if (first && lastWithCounters && first !== lastWithCounters) {
    const sent = (lastWithCounters.sent ?? 0) - (first.sent ?? 0);
    const lost = (lastWithCounters.lost ?? 0) - (first.lost ?? 0);
    // A counter going backwards is a new track (it has reconnected): it isn't counted.
    if (sent > 0 && lost >= 0) {
      // The lost ones are out of the sent ones: what went out and didn't arrive.
      loss = Math.min(100, (lost / sent) * 100);
    }
  }
  return { average, last, loss };
}

/** From how much outgoing loss it's warned that the voice may sound robotic. */
export const HIGH_LOSS_PERCENT = 3;

/** The connection quality, as the icon says it (colour and text). */
export type NetworkQuality = 'good' | 'fair' | 'poor' | 'unknown';

/**
 * The quality for the icon: the one LiveKit computes (`ConnectionQuality`, which already
 * weighs ping, loss and jitter) if there is one; if not, by the ping. The ping thresholds are
 * the ones noticed in a conversation: below 150 ms it isn't noticed, above 300 people talk
 * over each other.
 */
export function networkQuality(liveKitQuality: string | null, rtt: number | null): NetworkQuality {
  switch (liveKitQuality) {
    case 'excellent':
    case 'good':
      return 'good';
    case 'poor':
      return 'fair';
    case 'lost':
      return 'poor';
    default:
      if (rtt === null) return 'unknown';
      return rtt < 150 ? 'good' : rtt < 300 ? 'fair' : 'poor';
  }
}

// --- The media: which codec, on hardware or not, how much and through where ---

/** A video flow, the one sent or the one received. */
export interface VideoFlow {
  /** "H264", "VP9", "VP8", "AV1" (from the `mimeType`), or null. */
  readonly codec: string | null;
  /**
   * The codec's negotiated parameters (`sdpFmtpLine`), with the profile: in H.264,
   * `profile-level-id=640032` is High and `42e01f`, Baseline. Without the startup ones.
   */
  readonly params: string | null;
  /**
   * The average QP of this window's frames (`qpSum/framesEncoded` or `/framesDecoded`):
   * lower, more quality. Careful: in H.264 it goes from 0 to 51 and in VP9 and AV1, from 0
   * to 255.
   */
  readonly averageQp: number | null;
  /** The sender's `scalabilityMode` (`L1T1`, `L1T3`), or null. */
  readonly scalability: string | null;
  /**
   * The sender's, cumulative: how many times the resolution has changed due to a limitation
   * (`qualityLimitationResolutionChanges`; WebRTC's scaler lowers the resolution if the QP
   * rises), the key frames and the huge ones (`hugeFramesSent`). Null when receiving.
   */
  readonly resolutionChanges: number | null;
  readonly keyFrames: number | null;
  readonly hugeFrames: number | null;
  /** The browser's `encoderImplementation` or `decoderImplementation` ("libvpx"…). */
  readonly implementation: string | null;
  /** Whether it runs on hardware, if known. */
  readonly hardware: boolean | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly fps: number | null;
  /** What really goes out or comes in, in kbps (between this reading and the previous one). */
  readonly kbps: number | null;
  /** The sender's `qualityLimitationReason`: `cpu`, `bandwidth`, `other` or `none`. */
  readonly limitation: string | null;
  // Only when sending (null when receiving):
  /** What the capture gives (`media-source`): if it runs at fewer fps, the fault is before the codec. */
  readonly source: {
    readonly width: number | null;
    readonly height: number | null;
    readonly fps: number | null;
  } | null;
  /**
   * Encoding ms per frame between this reading and the previous one
   * (`totalEncodeTime/framesEncoded`). Above ~16 ms at 60 fps, CPU is short.
   */
  readonly msPerFrame: number | null;
  /** The bitrate the estimate asks of the encoder (`targetBitrate`), in kbps. */
  readonly targetKbps: number | null;
  /** Cumulative seconds with each limitation (`qualityLimitationDurations`). */
  readonly durations: Readonly<Record<string, number>> | null;
  /** Only when receiving (null when sending): how it reaches the viewer. */
  readonly reception: VideoReception | null;
}

/** What the receiver of a video says (`inbound-rtp`): whether it's smooth or choppy. */
export interface VideoReception {
  /** Frames per second arriving and being decoded, between this reading and the previous one. */
  readonly receivedFps: number | null;
  readonly decodedFps: number | null;
  /** Cumulative since watching started: those dropped without being shown. */
  readonly dropped: number | null;
  /** Freezes (no new frame for much longer than normal) and their total duration. */
  readonly freezes: number | null;
  readonly frozenSeconds: number | null;
  /** What each frame waits in the jitter buffer, in ms, in this window. */
  readonly jitterMs: number | null;
  /** Key frames requested (PLI) and packets requested again (NACK), cumulative. */
  readonly pli: number | null;
  readonly nack: number | null;
}

export interface AudioFlow {
  readonly codec: string | null;
  readonly kbps: number | null;
}

/** Where the connection with the voice server goes through. */
export interface NetworkRoute {
  /** `host` (direct), `srflx`/`prflx` (behind a NAT) or `relay` (TURN). */
  readonly type: string | null;
  /** `udp` or `tcp`, from here. */
  readonly protocol: string | null;
  /** With TURN, how the relay is reached: `udp`, `tcp` or `tls`. */
  readonly relayProtocol: string | null;
  /** The pair's `currentRoundTripTime`, in ms. */
  readonly rttMs: number | null;
}

export interface MediaStats {
  readonly audioOut: AudioFlow | null;
  readonly audioIn: AudioFlow | null;
  readonly videoOut: VideoFlow | null;
  readonly videoIn: VideoFlow | null;
  readonly route: NetworkRoute | null;
}

/** A codec's negotiated parameters, without `x-google-start-bitrate` (it's the startup's). */
function paramsOf(lines: readonly StatsLine[], codecId: string | undefined): string | null {
  if (codecId === undefined) return null;
  const fmtp = lines.find((l) => l.type === 'codec' && l.id === codecId)?.sdpFmtpLine;
  if (!fmtp) return null;
  const clean = fmtp
    .split(';')
    .filter((p) => p.length > 0 && !p.startsWith('x-google-'))
    .join(';');
  return clean.length > 0 ? clean : null;
}

/** "video/H264" → "H264". */
function codecOf(lines: readonly StatsLine[], codecId: string | undefined): string | null {
  if (codecId === undefined) return null;
  const mime = lines.find((l) => l.type === 'codec' && l.id === codecId)?.mimeType;
  return mime === undefined ? null : (mime.split('/')[1] ?? mime);
}

/**
 * Whether an implementation is hardware, by its name, when the browser doesn't say
 * (`powerEfficientEncoder`). Chrome calls the software ones "libvpx", "OpenH264", "libaom",
 * "dav1d" or "FFmpeg", and the hardware ones "…Accelerator", "MediaFoundation…", "D3D11…",
 * "VideoToolbox" or "ExternalEncoder/Decoder".
 */
export function isHardwareImplementation(
  implementation: string | null | undefined,
): boolean | null {
  if (!implementation) return null;
  if (/libvpx|openh264|libaom|dav1d|ffmpeg|software/i.test(implementation)) return false;
  if (
    /accelerat|mediafoundation|d3d11|dxva|videotoolbox|vaapi|v4l2|nvenc|external/i.test(
      implementation,
    )
  ) {
    return true;
  }
  return null;
}

/** Kbps of a byte counter between two readings of the same line. */
function kbpsOf(
  now: StatsLine,
  before: readonly StatsLine[] | null,
  field: 'bytesSent' | 'bytesReceived',
): number | null {
  const previous = before?.find((l) => l.id === now.id && l.type === now.type);
  const bytes = now[field];
  const bytesBefore = previous?.[field];
  if (bytes === undefined || bytesBefore === undefined) return null;
  if (now.timestamp === undefined || previous?.timestamp === undefined) return null;
  const ms = now.timestamp - previous.timestamp;
  if (ms <= 0 || bytes < bytesBefore) return null;
  return Math.round(((bytes - bytesBefore) * 8) / ms);
}

/** Of several lines, the one moving the most (with a codec's backup, there's a stopped one). */
function busiest(
  lines: readonly StatsLine[],
  before: readonly StatsLine[] | null,
  field: 'bytesSent' | 'bytesReceived',
): { line: StatsLine; kbps: number | null } | null {
  let best: { line: StatsLine; kbps: number | null } | null = null;
  for (const line of lines) {
    const kbps = kbpsOf(line, before, field);
    const weight = kbps ?? -1;
    const bestWeight = best ? (best.kbps ?? -1) : -2;
    if (
      weight > bestWeight ||
      (weight === bestWeight && (line[field] ?? 0) > (best?.line[field] ?? 0))
    ) {
      best = { line, kbps };
    }
  }
  return best;
}

function videoOf(
  all: readonly StatsLine[],
  before: readonly StatsLine[] | null,
  type: 'outbound-rtp' | 'inbound-rtp',
): VideoFlow | null {
  const sending = type === 'outbound-rtp';
  const field = sending ? 'bytesSent' : 'bytesReceived';
  const chosen = busiest(
    all.filter((l) => l.type === type && l.kind === 'video'),
    before,
    field,
  );
  if (!chosen) return null;
  const { line, kbps } = chosen;
  const implementation =
    (sending ? line.encoderImplementation : line.decoderImplementation) ?? null;
  const powerEfficient = sending ? line.powerEfficientEncoder : line.powerEfficientDecoder;
  const source =
    sending && line.mediaSourceId !== undefined
      ? all.find((l) => l.type === 'media-source' && l.id === line.mediaSourceId)
      : undefined;
  const previous = before?.find((l) => l.id === line.id && l.type === line.type);
  const frames = (line.framesEncoded ?? 0) - (previous?.framesEncoded ?? 0);
  const seconds = (line.totalEncodeTime ?? 0) - (previous?.totalEncodeTime ?? 0);
  const withQp = sending ? frames : (line.framesDecoded ?? 0) - (previous?.framesDecoded ?? 0);
  const qp = (line.qpSum ?? 0) - (previous?.qpSum ?? 0);
  return {
    codec: codecOf(all, line.codecId),
    params: paramsOf(all, line.codecId),
    averageQp:
      previous && line.qpSum !== undefined && previous.qpSum !== undefined && withQp > 0 && qp >= 0
        ? Math.round((qp / withQp) * 10) / 10
        : null,
    scalability: sending ? (line.scalabilityMode ?? null) : null,
    resolutionChanges: sending ? (line.qualityLimitationResolutionChanges ?? null) : null,
    keyFrames: sending ? (line.keyFramesEncoded ?? null) : null,
    hugeFrames: sending ? (line.hugeFramesSent ?? null) : null,
    implementation,
    hardware: powerEfficient ?? isHardwareImplementation(implementation),
    width: line.frameWidth ?? null,
    height: line.frameHeight ?? null,
    fps: line.framesPerSecond === undefined ? null : Math.round(line.framesPerSecond),
    kbps,
    limitation: sending ? (line.qualityLimitationReason ?? null) : null,
    source: source
      ? {
          width: source.width ?? null,
          height: source.height ?? null,
          fps: source.framesPerSecond === undefined ? null : Math.round(source.framesPerSecond),
        }
      : null,
    msPerFrame:
      sending && previous && line.totalEncodeTime !== undefined && frames > 0 && seconds >= 0
        ? Math.round(((seconds * 1000) / frames) * 10) / 10
        : null,
    targetKbps:
      sending && line.targetBitrate !== undefined ? Math.round(line.targetBitrate / 1000) : null,
    durations: sending ? (line.qualityLimitationDurations ?? null) : null,
    reception: sending ? null : receptionOf(line, previous),
  };
}

/** Per second, between two readings of a counter; null if it can't be done. */
function perSecond(
  now: StatsLine,
  previous: StatsLine | undefined,
  field: 'framesReceived' | 'framesDecoded',
): number | null {
  const value = now[field];
  const before = previous?.[field];
  if (value === undefined || before === undefined || now.timestamp === undefined) return null;
  const ms = now.timestamp - (previous?.timestamp ?? now.timestamp);
  if (ms <= 0 || value < before) return null;
  return Math.round(((value - before) * 1000) / ms);
}

function receptionOf(line: StatsLine, previous: StatsLine | undefined): VideoReception {
  const emitted = (line.jitterBufferEmittedCount ?? 0) - (previous?.jitterBufferEmittedCount ?? 0);
  const wait = (line.jitterBufferDelay ?? 0) - (previous?.jitterBufferDelay ?? 0);
  return {
    receivedFps: perSecond(line, previous, 'framesReceived'),
    decodedFps: perSecond(line, previous, 'framesDecoded'),
    dropped: line.framesDropped ?? null,
    freezes: line.freezeCount ?? null,
    frozenSeconds:
      line.totalFreezesDuration === undefined
        ? null
        : Math.round(line.totalFreezesDuration * 10) / 10,
    jitterMs:
      previous && line.jitterBufferDelay !== undefined && emitted > 0 && wait >= 0
        ? Math.round((wait * 1000) / emitted)
        : null,
    pli: line.pliCount ?? null,
    nack: line.nackCount ?? null,
  };
}

/**
 * The simulcast layer arriving, comparing its height with the whole screen's: the high one,
 * or a low one (the SFU sends the low one if the viewer has a small viewer or is short of
 * network). Null if unknown.
 */
export function receivedLayer(
  receivedHeight: number | null,
  screenHeight: number | null,
): 'high' | 'low' | null {
  if (!receivedHeight || !screenHeight) return null;
  return receivedHeight >= screenHeight * 0.75 ? 'high' : 'low';
}

function audioOf(
  all: readonly StatsLine[],
  before: readonly StatsLine[] | null,
  type: 'outbound-rtp' | 'inbound-rtp',
  track: string | null = null,
): AudioFlow | null {
  const field = type === 'outbound-rtp' ? 'bytesSent' : 'bytesReceived';
  /** The track an outgoing line comes from (by its `media-source`). */
  const fromTrack = (l: StatsLine): boolean =>
    track === null ||
    all.some(
      (f) => f.type === 'media-source' && f.id === l.mediaSourceId && f.trackIdentifier === track,
    );
  const lines = all.filter((l) => l.type === type && l.kind === 'audio' && fromTrack(l));
  if (lines.length === 0) return null;
  // What comes in is the sum of everyone heard; what goes out, the microphone (without the
  // screen's sound, if its track is given).
  const rates = lines.map((l) => kbpsOf(l, before, field));
  const withRate = rates.filter((k): k is number => k !== null);
  return {
    codec: codecOf(all, lines[0]?.codecId),
    kbps: withRate.length === 0 ? null : withRate.reduce((a, b) => a + b, 0),
  };
}

/**
 * What's sent and what's received, with which codec and through where, from a `getStats()`
 * report and the previous one (for the kbps). It's what the "Voice connection" panel shows and
 * what goes in the debug data.
 */
export function mediaDetails(
  lines: readonly StatsLine[],
  before: readonly StatsLine[] | null,
  /** The id of the published microphone track, so as not to count the screen's sound. */
  microphone: string | null = null,
): MediaStats {
  const pair = pairInUse(lines);
  const local =
    pair?.localCandidateId === undefined
      ? undefined
      : lines.find((l) => l.type === 'local-candidate' && l.id === pair.localCandidateId);
  return {
    audioOut: audioOf(lines, before, 'outbound-rtp', microphone),
    audioIn: audioOf(lines, before, 'inbound-rtp'),
    videoOut: videoOf(lines, before, 'outbound-rtp'),
    videoIn: videoOf(lines, before, 'inbound-rtp'),
    route: local
      ? {
          type: local.candidateType ?? null,
          protocol: local.protocol ?? null,
          relayProtocol: local.candidateType === 'relay' ? (local.relayProtocol ?? null) : null,
          rttMs:
            pair?.currentRoundTripTime === undefined
              ? null
              : Math.round(pair.currentRoundTripTime * 1000),
        }
      : null,
  };
}

/** How the route is told: direct over UDP (the good one), over TCP or through a TURN relay. */
export type RouteKind = 'udp' | 'tcp' | 'relay' | 'unknown';

export function routeKind(route: NetworkRoute | null): RouteKind {
  if (!route) return 'unknown';
  if (route.type === 'relay') return 'relay';
  if (route.protocol === 'tcp') return 'tcp';
  if (route.protocol === 'udp') return 'udp';
  return 'unknown';
}

/** A codec's name as it's written: "H.264", "Opus", "VP9". */
export function codecDisplayName(codec: string | null): string | null {
  if (codec === null) return null;
  const normal = codec.toUpperCase();
  if (normal === 'H264') return 'H.264';
  if (normal === 'H265') return 'H.265';
  if (normal === 'OPUS') return 'Opus';
  return normal;
}
