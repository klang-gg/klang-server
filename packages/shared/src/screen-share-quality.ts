/**
 * The quality of a screen share, enforced from the server (docs/05, enforced screen share
 * quality).
 *
 * The plan's limit (resolution and fps of `maxScreenShareQuality`, docs/06) is applied by
 * the sharer's client when capturing and encoding; a modified client can skip it. Calls are
 * end-to-end encrypted, so the SFU doesn't see the image, but it does see what's declared on
 * publishing (width and height of the track and its layers) and the size of what it
 * forwards; and whoever **watches** the screen share sees the already decrypted frames.
 * With that it's decided whether a stream goes above what the plan allows.
 *
 * Here the pure part, shared by the API and the web: the bitrate table, the margins, the
 * decision (`screenShareExcesses`) and the body of a viewer's report.
 */
import { z } from 'zod';

import { SCREEN_SHARE_QUALITIES, type VideoQuality } from './entitlements.js';
import { snowflakeSchema } from './user.js';

export type ScreenShareCodec = 'av1' | 'h264' | 'vp9';

/**
 * The screen share bitrate cap, in bps. It's a ceiling: a still screen (text) spends much
 * less, because the encoder has nothing to send; the ceiling is reached with motion, which
 * is where it was needed.
 *
 * VP9: the ones measured in October 2026 (docs/05). With hardware (H.264 and AV1), their
 * own table: the GPU's encoder, configured for real time, needs about a third more for the
 * same image. AV1 carries the same caps as H.264 and what it gains is quality, not savings.
 * See the egress cost in docs/05 and docs/06.
 *
 * 1440p60 (Pro and Tier 2 since 0.0.18): 12 Mbps with hardware, what was measured (docs/05, sharp
 * screen share) as the most noticeable thing after the codec; with VP9, 9 Mbps
 * (three quarters, like 720p30 and 1080p30). 1440p at 30 fps isn't offered: if it comes,
 * it gets 1080p60's, which moves almost the same pixels per second.
 *
 * It lives here (and not only in the web) because the API checks what viewers measure
 * against the same table.
 */
export function screenShareBitrate(quality: VideoQuality, codec: ScreenShareCodec): number {
  const huge = quality.height > 1080;
  const large = quality.height >= 1080;
  const smooth = quality.fps >= 60;
  if (codec !== 'vp9') {
    if (huge) return smooth ? 12_000_000 : 8_000_000;
    if (large) return smooth ? 8_000_000 : 6_000_000;
    return smooth ? 6_000_000 : 4_000_000;
  }
  if (huge) return smooth ? 9_000_000 : 7_000_000;
  if (large) return smooth ? 7_000_000 : 4_500_000;
  return smooth ? 4_500_000 : 3_000_000;
}

/**
 * The margins before considering something an excess. What's compared are averages over a
 * window (`MEASUREMENT_WINDOW_MS`), not peaks, and even so there's slack: the browser's
 * scaling doesn't always land on the exact pixel, measured fps wobble a bit and a key frame
 * weighs several times a normal one.
 *
 * - **Side:** each side (the long and the short one, so a vertical window doesn't count as
 *   bigger) up to 10 % above. 720p allows up to 1408 × 792; a 1080p (1920 × 1080) clearly
 *   goes over; with 1440p (Pro), up to 2816 × 1584, and a 4K goes over.
 * - **fps:** up to 20 % above: 30 allows up to 36, and 60 fps clearly goes over.
 * - **Bitrate:** the hardware cap (H.264 and AV1, the highest of the table) plus 30 %:
 *   720p30 allows up to 5.2 Mbps; 1080p60, 10.4; 1440p60, 15.6.
 */
export const SCREEN_SHARE_MARGINS = { side: 1.1, fps: 1.2, bitrate: 1.3 } as const;

/**
 * How long a viewer measures before taking an average: 20 s. Shorter, a key frame (or a
 * burst on a scene change) would weigh on the bitrate; longer, a cheater would take longer
 * to be seen.
 */
export const MEASUREMENT_WINDOW_MS = 20_000;

/**
 * The average over a window of what reaches a viewer of a screen share (or, since 0.0.18,
 * of a camera: the measurement is the same, `camera-quality.ts`).
 */
export interface VideoMeasurement {
  /** The size of the decoded frames (the window's median). */
  readonly width: number;
  readonly height: number;
  /** Decoded frames per second, on average. */
  readonly fps: number;
  /** Bits per second received, on average (without RTP headers). */
  readonly bitrate: number;
  /** How long the window lasted. */
  readonly seconds: number;
}

export type QualityExcess = 'resolution' | 'fps' | 'bitrate';

/** Whether a size (of a frame or declared) is above the allowed one, with the side margin. */
export function exceedsSize(
  size: { readonly width: number; readonly height: number },
  allowed: VideoQuality,
): boolean {
  const longSide = Math.max(size.width, size.height);
  const shortSide = Math.min(size.width, size.height);
  const allowedLongSide = Math.max(allowed.width, allowed.height);
  const allowedShortSide = Math.min(allowed.width, allowed.height);
  return (
    longSide > allowedLongSide * SCREEN_SHARE_MARGINS.side ||
    shortSide > allowedShortSide * SCREEN_SHARE_MARGINS.side
  );
}

/** The bitrate from which a stream with that quality goes over (with the margin). */
export function maxScreenShareBitrate(allowed: VideoQuality): number {
  return screenShareBitrate(allowed, 'h264') * SCREEN_SHARE_MARGINS.bitrate;
}

/** In what a measurement goes over what a quality allows (empty: in nothing). */
export function screenShareExcesses(
  measurement: Pick<VideoMeasurement, 'width' | 'height' | 'fps' | 'bitrate'>,
  allowed: VideoQuality,
): QualityExcess[] {
  const excesses: QualityExcess[] = [];
  if (exceedsSize(measurement, allowed)) excesses.push('resolution');
  if (measurement.fps > allowed.fps * SCREEN_SHARE_MARGINS.fps) excesses.push('fps');
  if (measurement.bitrate > maxScreenShareBitrate(allowed)) excesses.push('bitrate');
  return excesses;
}

/**
 * Whether an excess is clear: resolution or fps, which belong to the frame itself and don't
 * depend on what's being watched. Bitrate alone, no: a scene with lots of motion or a
 * network that retransmits can bring it close to the cap without any cheating. It's what
 * the API requires to take a single viewer's word for it (docs/05).
 */
export function isClearExcess(excesses: readonly QualityExcess[]): boolean {
  return excesses.includes('resolution') || excesses.includes('fps');
}

/**
 * The lowest quality that can be shared (720p at 30 fps, the free plan's). A viewer only
 * reports what goes above this: what's below is allowed by any plan, and so the API
 * receives nothing from almost any screen share.
 */
export const LOWEST_SCREEN_SHARE_QUALITY: VideoQuality = SCREEN_SHARE_QUALITIES[0].quality;

/** What is being measured: the screen share or the camera (docs/05). */
export const QUALITY_REPORT_SOURCES = ['screen', 'camera'] as const;
export type QualityReportSource = (typeof QUALITY_REPORT_SOURCES)[number];

/**
 * `POST /channels/:channelId/voice/stream-reports`: what a viewer has measured of the screen
 * share (or the camera) of someone in their voice channel. The caps are those of something
 * measurable (8K, 240 fps, 1 Gbps): anything above is a made-up report.
 *
 * `source` came with 0.0.18, when the camera was enforced too. A 0.0.17 client doesn't send
 * it, and theirs was always a screen share: by default, `screen`.
 */
export const qualityReportSchema = z.strictObject({
  userId: snowflakeSchema,
  source: z.enum(QUALITY_REPORT_SOURCES).default('screen'),
  measurement: z.strictObject({
    width: z.number().int().min(1).max(8192),
    height: z.number().int().min(1).max(8192),
    fps: z.number().min(0).max(240),
    bitrate: z.number().min(0).max(1_000_000_000),
    seconds: z.number().min(10).max(120),
  }),
});

export type QualityReport = z.infer<typeof qualityReportSchema>;

/**
 * What the API answers to a report: the quality that person is allowed for that source
 * (their screen share's or their camera's).
 */
export interface QualityReportResponse {
  readonly quality: VideoQuality;
}
