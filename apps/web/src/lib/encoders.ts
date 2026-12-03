/**
 * Which video codecs this computer can encode, and which on hardware: the browser is asked
 * with `MediaCapabilities.encodingInfo({ type: 'webrtc' })`, whose `powerEfficient` says
 * whether it runs on the GPU (NVENC, Quick Sync, AMF, VideoToolbox). The decision, pure and
 * with tests, is in `screen-stream.ts`.
 *
 * For H.264 it asks about each profile the browser can send (`RTCRtpSender.getCapabilities`),
 * because it doesn't give the same answer for all of them: on an RTX with Chrome 154, 42001f
 * (Baseline), 4d001f (Main) and 640032 (High) run on hardware and 42e01f (Constrained
 * Baseline) doesn't. And each encoder announces High with its level (640032, also in Electron
 * 44; 640033 with D3D12; 640020 in Electron 38).
 */
import type { VideoQuality } from '@klang/shared';

import { h264Profile, type CodecCapability, type EncodingCapabilities } from './screen-stream.js';

/** What's known about the computer and, on top, which H.264 profiles run on hardware. */
export interface KnownEncodingCapabilities extends EncodingCapabilities {
  /** The H.264 `profile-level-id`s that run on hardware ("640032", "42001f"…). */
  readonly hardwareH264Profiles: readonly string[];
}

/** In case `getCapabilities` says nothing: the usual profiles. */
const DEFAULT_H264 = [
  'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f',
  'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
  'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=4d001f',
];

async function ask(
  contentType: string,
  quality: VideoQuality,
  bitrate: number,
): Promise<CodecCapability | null> {
  try {
    const info = await navigator.mediaCapabilities.encodingInfo({
      type: 'webrtc',
      video: {
        contentType,
        width: quality.width,
        height: quality.height,
        bitrate,
        framerate: quality.fps,
      },
    });
    return { supported: info.supported, powerEfficient: info.supported && info.powerEfficient };
  } catch {
    // Without `type: 'webrtc'` (Firefox) or without MediaCapabilities: unknown.
    return null;
  }
}

/** The best of several answers: with one on hardware, it's enough. */
function best(answers: readonly (CodecCapability | null)[]): CodecCapability | null {
  const known = answers.filter((r): r is CodecCapability => r !== null);
  if (known.length === 0) return null;
  return {
    supported: known.some((r) => r.supported),
    powerEfficient: known.some((r) => r.powerEfficient),
  };
}

/** The video codecs the browser can send over WebRTC. */
function sendableCodecs(): readonly RTCRtpCodec[] {
  try {
    return RTCRtpSender.getCapabilities('video')?.codecs ?? [];
  } catch {
    return [];
  }
}

/** The H.264 `fmtp` lines with fragmentation it can send, without repeating a profile. */
function sendableH264Profiles(codecs: readonly RTCRtpCodec[]): string[] {
  const lines = codecs
    .filter(
      (c) =>
        c.mimeType.toLowerCase() === 'video/h264' &&
        (c.sdpFmtpLine ?? '').includes('packetization-mode=1'),
    )
    .map((c) => c.sdpFmtpLine ?? '');
  const seen = new Set<string>();
  return lines.filter((line) => {
    const profile = h264Profile(line);
    if (!profile || seen.has(profile)) return false;
    seen.add(profile);
    return true;
  });
}

/**
 * Whether the browser accepts `maintain-framerate-and-resolution` as the preference when
 * degrading: if it doesn't know it, `setParameters` fails with `TypeError` when reading the
 * enum. It's tried on a transceiver that never gets negotiated.
 */
async function supportsMaintainFramerateAndResolution(): Promise<boolean> {
  let pc: RTCPeerConnection | null = null;
  try {
    pc = new RTCPeerConnection();
    const { sender } = pc.addTransceiver('video', { direction: 'sendonly' });
    const parameters = sender.getParameters();
    // Not in the DOM types yet.
    (parameters as { degradationPreference?: string }).degradationPreference =
      'maintain-framerate-and-resolution';
    await sender.setParameters(parameters);
    return true;
  } catch {
    return false;
  } finally {
    pc?.close();
  }
}

const answers = new Map<string, Promise<KnownEncodingCapabilities>>();

/** What this computer can do at that quality. It's asked once per quality. */
export function encodingCapabilities(
  quality: VideoQuality,
  bitrate: number,
): Promise<KnownEncodingCapabilities> {
  const key = `${String(quality.width)}x${String(quality.height)}@${String(quality.fps)}`;
  let answer = answers.get(key);
  if (!answer) {
    answer = (async () => {
      const codecs = sendableCodecs();
      const sends = (mime: string) =>
        codecs.some((c) => c.mimeType.toLowerCase() === mime.toLowerCase());
      const h264 = sends('video/H264')
        ? sendableH264Profiles(codecs).length > 0
          ? sendableH264Profiles(codecs)
          : DEFAULT_H264
        : [];
      const [byProfile, vp9, av1, keeps] = await Promise.all([
        Promise.all(h264.map((fmtp) => ask(`video/H264;${fmtp}`, quality, bitrate))),
        ask('video/VP9', quality, bitrate),
        sends('video/AV1') ? ask('video/AV1', quality, bitrate) : Promise.resolve(null),
        supportsMaintainFramerateAndResolution(),
      ]);
      const hardwareProfiles = h264.flatMap((fmtp, i) =>
        byProfile[i]?.powerEfficient ? [h264Profile(fmtp) ?? ''] : [],
      );
      return {
        h264: best(byProfile),
        vp9,
        av1,
        keepsResolutionAndFps: keeps,
        hardwareH264Profiles: hardwareProfiles,
      };
    })();
    answers.set(key, answer);
  }
  return answer;
}
