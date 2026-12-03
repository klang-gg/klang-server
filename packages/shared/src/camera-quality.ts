/**
 * Camera quality, enforced from the server (docs/05, enforced camera
 * quality). The same as the screen share (`screen-share-quality.ts`), with its own
 * table and its own way of measuring the size.
 *
 * The camera only exists in DM and group calls (docs/00), which have no tier: the limit is
 * each person's `maxCameraQuality` from `getEntitlements(null, plan)`. The client of whoever
 * turns it on applies it when capturing (`setCameraEnabled` with that resolution) and when
 * encoding (the bitrate from `cameraBitrate`); a modified client ("Klangcord" sets 8 Mbps
 * on every sender, the camera included) can skip it. The server checks it against what the
 * track declares in LiveKit and what its viewers measure.
 *
 * Here the pure part, shared by the API and the web: the table, the margins and the
 * decision (`cameraExcesses`). The report and the measurement are the screen share ones,
 * with `source: 'camera'`.
 */
import { FREE_ENTITLEMENTS, type VideoQuality } from './entitlements.js';
import type { QualityExcess, VideoMeasurement } from './screen-share-quality.js';

/**
 * The bitrate cap of the camera's high layer, in bps: livekit-client's presets (2.22.3,
 * `VideoPresets`) for VP8, the camera's codec since calls became end-to-end encrypted
 * (docs/05). 720p30, 1.7 Mbps (`h720`); 1080p30, 3 Mbps (`h1080`). Until 0.0.17 the client
 * took them from livekit-client without stating them; now it passes them itself
 * (`videoEncoding`) with this same table, so the web and the API don't depend on
 * livekit-client changing them.
 *
 * With simulcast two small layers also go out (`h180` and `h360`, 0.16 and 0.45 Mbps at 20
 * fps): what someone sending 720p30 uploads is ~2.3 Mbps, but each viewer gets a single
 * layer, and the one measured is the high one.
 */
export function cameraBitrate(quality: VideoQuality): number {
  return quality.height >= 1080 ? 3_000_000 : 1_700_000;
}

/**
 * The margins, the screen share ones and for the same reason (what's compared are 20 s
 * averages, and scaling and fps wobble a bit): 10 % on the side, 20 % on fps and 30 % on
 * bitrate. 720p30 allows up to 36 fps and 2.21 Mbps.
 *
 * The size is measured differently from the screen share: the long side against the plan's
 * long side, and the short one against **three quarters** of the long one. Many webcams only
 * have 4:3 modes and not every browser crops to 16:9 (Chrome does; Firefox and Safari may
 * give the native mode): 1280 × 960 with a 720p plan is a normal camera, not a trick. So
 * 720p allows up to 1408 × 1056, and a 1080p (1920 × 1080, or 1440 × 1080 in 4:3) goes over.
 */
export const CAMERA_MARGINS = { side: 1.1, fps: 1.2, bitrate: 1.3 } as const;

/** Whether a camera size (of a frame or declared) is above the allowed one, with its margin. */
export function exceedsCameraSize(
  size: { readonly width: number; readonly height: number },
  allowed: VideoQuality,
): boolean {
  const longSide = Math.max(size.width, size.height);
  const shortSide = Math.min(size.width, size.height);
  const allowedLongSide = Math.max(allowed.width, allowed.height);
  return (
    longSide > allowedLongSide * CAMERA_MARGINS.side ||
    shortSide > allowedLongSide * (3 / 4) * CAMERA_MARGINS.side
  );
}

/** The bitrate from which a camera with that quality goes over (with the margin). */
export function maxCameraBitrate(allowed: VideoQuality): number {
  return cameraBitrate(allowed) * CAMERA_MARGINS.bitrate;
}

/** In what a camera's measurement goes over what a quality allows (empty: in nothing). */
export function cameraExcesses(
  measurement: Pick<VideoMeasurement, 'width' | 'height' | 'fps' | 'bitrate'>,
  allowed: VideoQuality,
): QualityExcess[] {
  const excesses: QualityExcess[] = [];
  if (exceedsCameraSize(measurement, allowed)) excesses.push('resolution');
  if (measurement.fps > allowed.fps * CAMERA_MARGINS.fps) excesses.push('fps');
  if (measurement.bitrate > maxCameraBitrate(allowed)) excesses.push('bitrate');
  return excesses;
}

/**
 * The lowest quality a camera can have (the free plan's, 720p at 30 fps). A viewer only
 * reports what goes above this, as with the screen share.
 */
export const LOWEST_CAMERA_QUALITY: VideoQuality = FREE_ENTITLEMENTS.maxCameraQuality;
