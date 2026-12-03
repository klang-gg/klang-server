/**
 * How a shared screen is sent (docs/05, screen share codec and mode). The system
 * decides everything, without options for the person, as in Discord:
 *
 * - **The codec**, according to what the computer can do, the best by measured quality that
 *   runs on hardware: AV1, H.264 (High if possible) or, if there's none, VP9 in software.
 *   `MediaCapabilities.encodingInfo` says so with `powerEfficient`. **With end-to-end
 *   encryption (every call since 0.0.16), always H.264**: without backup codecs, it has to be
 *   one everyone decodes (`chooseCodec`).
 * - **The mode**, according to what's shown: "detail" for text and code (resolution intact)
 *   or "motion" for a game or a video (smoothness). It starts with what's known (a game
 *   detected in the shared window) and changes by itself during the stream with what's
 *   measured, with hysteresis so it doesn't oscillate.
 * - **The bitrate**, according to the plan's quality (resolution and fps, which are docs/06's
 *   limit) and the codec (`screenShareBitrate`, in @klang/shared).
 *
 * Only the pure part here, with tests. Who measures and applies is in `voice.ts`.
 */
import type { VideoQuality, ScreenShareCodec } from '@klang/shared';

// The codec and the bitrate table (`screenShareBitrate`) live in @klang/shared: the API checks
// with the same table what the viewers measure (docs/05, enforced screen share quality).
export type { ScreenShareCodec };

/** What `encodingInfo` says about a codec, or `null` if it couldn't be asked. */
export interface CodecCapability {
  readonly supported: boolean;
  /** Whether it runs on hardware: `powerEfficient`. */
  readonly powerEfficient: boolean;
}

export interface EncodingCapabilities {
  /** The best of the H.264 profiles asked (one on hardware is enough). */
  readonly h264: CodecCapability | null;
  readonly vp9: CodecCapability | null;
  readonly av1: CodecCapability | null;
  /**
   * Whether the browser accepts `degradationPreference: 'maintain-framerate-and-resolution'`
   * (Chrome 154 and Electron 44's Chromium 152 do; Electron 38's Chromium 140 doesn't).
   * Without it, AV1 isn't worth it: see `chooseCodec`.
   */
  readonly keepsResolutionAndFps?: boolean;
}

export interface ChosenCodec {
  readonly codec: ScreenShareCodec;
  /** Whether it's expected to run on hardware (what was seen with `encodingInfo`). */
  readonly hardware: boolean;
}

/**
 * The screen's codec: the best by quality that the computer encodes on hardware. Measured in
 * October 2026 with a synthetic game at 1080p60 and 8 Mbps, really shared from Electron 38 and
 * Chrome 154 with an RTX 5070 Ti (docs/05, sharp screen share), with the PSNR and SSIM of
 * what reaches the viewer:
 *
 * 1. **AV1 on hardware**: the best (SSIM 0.79 against 0.76 for H.264 High and 0.72 for
 *    Baseline; what Baseline gives with 12 Mbps). Only if the browser can keep resolution and
 *    fps (`keepsResolutionAndFps`): so that LiveKit can switch whoever doesn't decode AV1 to
 *    the backup codec, AV1 goes in a single layer, and with a single layer WebRTC drops to
 *    720p (or to 30 fps) as soon as the QP rises, which in a game is always. With that
 *    preference it stays at 1080p at 57 fps. Today, in practice, it's the desktop app since
 *    0.0.12 (Electron 44, which enables the GPU's AV1 encoder) and Chrome with that encoder
 *    enabled by hand.
 * 2. **H.264 on hardware**, in the best profile the GPU has (see `h264ProfilesToOffer`).
 *    Everyone decodes it: Chrome, Edge, Firefox (tested with High) and Safari.
 * 3. **VP9 in software** for the rest: with sharp text and edges it gives more quality per bit
 *    than VP8 and than H.264 in software, and it carries temporal layers (L1T3) that let the
 *    SFU lower the fps for whoever is short. In a game at 1080p60 it stays at 31-39 fps.
 *
 * HEVC no: the GPU encodes it, but neither Edge nor Firefox decode it over WebRTC.
 *
 * **With end-to-end encryption (every call since 0.0.16), always H.264**, on hardware if
 * there is one and otherwise in software (OpenH264). livekit-client doesn't publish backup
 * codecs on an encrypted track (`backupCodec`; its code says so, as pending), so the screen's
 * codec has to be decodable by everyone watching. AV1 would leave without an image whoever has
 * no decoder (Safari without hardware AV1), and VP9 old Safari. Everyone decodes H.264, it
 * runs on the GPU on almost every computer and it keeps the low layer (simulcast). If
 * livekit-client ever encrypts the backups, it goes back to the above (docs/05, sharp screen
 * share).
 */
export function chooseCodec(
  capabilities: EncodingCapabilities,
  /** The ones already seen in this browser to end up in software despite `encodingInfo`. */
  discarded: ReadonlySet<ScreenShareCodec> = new Set(),
  { encrypted = false }: { readonly encrypted?: boolean } = {},
): ChosenCodec {
  const { av1, h264 } = capabilities;
  if (encrypted)
    return { codec: 'h264', hardware: h264?.supported === true && h264.powerEfficient };
  if (
    av1?.supported &&
    av1.powerEfficient &&
    capabilities.keepsResolutionAndFps === true &&
    !discarded.has('av1')
  ) {
    return { codec: 'av1', hardware: true };
  }
  if (h264?.supported && h264.powerEfficient && !discarded.has('h264')) {
    return { codec: 'h264', hardware: true };
  }
  return { codec: 'vp9', hardware: capabilities.vp9?.powerEfficient === true };
}

export type ScreenMode = 'detail' | 'motion';

/**
 * The preference when degrading. `maintain-framerate-and-resolution` isn't in TypeScript's
 * types yet (nor in Electron 38; it is in Electron 44): it lowers neither the resolution nor
 * the fps, it only raises the QP (and, with congestion, the encoder drops frames, like
 * Discord).
 */
export type DegradationPreference = RTCDegradationPreference | 'maintain-framerate-and-resolution';

export interface ModeSettings {
  readonly contentHint: 'detail' | 'motion';
  readonly degradationPreference: DegradationPreference;
}

/**
 * What each mode asks of the encoder.
 *
 * - **Detail**: resolution intact (`maintain-resolution`): the text has to be readable, and if
 *   the network falls short, fps are lowered.
 * - **Motion**: `balanced`. If network or CPU fall short, it lowers the resolution a bit and
 *   the fps a bit, instead of freezing the image at 1 fps (what `maintain-resolution` did in a
 *   game) or turning it into low-resolution mush (what `maintain-framerate` can do). With
 *   **AV1**, `maintain-framerate-and-resolution`: it goes in a single layer (see
 *   `publishOptions`), and with a single layer `balanced` leaves a game at 720p even
 *   with spare network (measured: WebRTC's scaler looks at the QP, not the network). With
 *   H.264 it doesn't happen because the low layer (simulcast) turns that scaler off.
 *
 * The `contentHint` is **always `motion`**, with every codec and in both modes, and it's set
 * once when publishing. Measured in October 2026 with a synthetic game at 1080p60:
 *
 * - **Changing it mid-stream** makes Chrome rebuild the encoder: a huge key frame, 2-3 fps for
 *   a few seconds and then QP 51 spending a third of the bitrate while it "pays" the excess.
 *   Those were the stutters and the blur (the screen went from detail to motion after ~5 s,
 *   and then every time what was shown changed).
 * - With H.264 through **Media Foundation** (NVENC), `detail` pins the QP at 35 without looking
 *   at the bitrate: it overshoots the target, the bandwidth estimate sinks and the viewer
 *   freezes. With `motion`, it fills 7-8 Mbps at 60 fps from the first second.
 * - With H.264 through **D3D12** both settle the same (after a few seconds at the start).
 * - With VP9, `detail` with temporal layers doesn't go beyond 5 fps (that's why livekit-client
 *   forces `motion` when publishing VP9).
 *
 * The preference when degrading is changed live without rebuilding anything.
 */
export function modeSettings(mode: ScreenMode, codec: ScreenShareCodec = 'h264'): ModeSettings {
  if (mode === 'detail') {
    return { contentHint: 'motion', degradationPreference: 'maintain-resolution' };
  }
  return {
    contentHint: 'motion',
    degradationPreference: codec === 'av1' ? 'maintain-framerate-and-resolution' : 'balanced',
  };
}

/** What's known at the start: the game the desktop sees and what has been chosen. */
export interface StartHints {
  /** The game detected now (docs/00, game activity), or null. */
  readonly game: { readonly name: string; readonly executable: string } | null;
  /** What was chosen in the desktop picker, or null (browser, or unknown). */
  readonly source: { readonly name: string; readonly type: 'screen' | 'window' } | null;
}

/** Lowercase and only letters and numbers: "VALORANT  " and "valorant" are the same. */
function normalize(text: string): string {
  return text
    .normalize('NFKD')
    .toLowerCase()
    .replace(/\.exe$/, '')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

/** Whether a window's title is a game's (or contains it: "Minecraft* 1.21"). */
export function isGameWindow(
  windowTitle: string,
  game: { readonly name: string; readonly executable: string },
): boolean {
  const title = normalize(windowTitle);
  if (title.length === 0) return false;
  return [game.name, game.executable]
    .map(normalize)
    .some((name) => name.length >= 3 && (title.includes(name) || name.includes(title)));
}

/**
 * The mode it starts with: motion if a detected game's window is shared, or the whole screen
 * while one is open (normally that's what's being shown). If not, detail. If it's wrong, the
 * measurement corrects it in seconds.
 */
export function initialMode({ game, source }: StartHints): ScreenMode {
  if (!game || !source) return 'detail';
  if (source.type === 'screen') return 'motion';
  return isGameWindow(source.name, game) ? 'motion' : 'detail';
}

/** A reading of what's being sent (from the sender's `getStats`, every `CADA_MS`). */
export interface SendReading {
  /** Frames per second the capture gives (`media-source`), or null. */
  readonly sourceFps: number | null;
  /** Bitrate going out now, in bps, or null. */
  readonly bitrate: number | null;
  /** The encoder's cap in bps (`targetBitrate`, or the `maxBitrate` set), or null. */
  readonly target: number | null;
}

export interface ModeState {
  readonly mode: ScreenMode;
  /** Consecutive readings asking for the opposite of the current mode. */
  readonly streak: number;
}

/** How often the stream is read. */
export const SEND_READING_INTERVAL_MS = 2_000;
/** Consecutive readings with motion to switch to "motion": 4 s. */
export const READINGS_FOR_MOTION = 2;
/** Consecutive still readings to go back to "detail": 10 s (it takes longer on purpose). */
export const READINGS_FOR_DETAIL = 5;

/**
 * What this reading looks like:
 *
 * - **motion**: the capture gives almost all the fps requested (in Chrome, a still screen
 *   gives far fewer: it only sends frames when something changes) and the encoder spends a
 *   good part of its cap (a still image is encoded in almost nothing, even if frames arrive).
 * - **still**: few fps from the capture, or almost no bitrate.
 * - **unclear** in between (typing, scrolling for a while): it counts neither for nor against.
 */
export function classifyReading(
  reading: SendReading,
  requestedFps: number,
): 'motion' | 'still' | 'unclear' {
  const { sourceFps: fps, bitrate, target } = reading;
  const usage = bitrate !== null && target !== null && target > 0 ? bitrate / target : null;
  if (usage === null) return 'unclear';
  if (fps !== null) {
    if (fps >= requestedFps * 0.6 && usage >= 0.4) return 'motion';
    if (fps < requestedFps * 0.3 || usage < 0.15) return 'still';
    return 'unclear';
  }
  // Without the capture's count, only the bitrate, with wider margins.
  if (usage >= 0.6) return 'motion';
  if (usage < 0.15) return 'still';
  return 'unclear';
}

/**
 * The mode after a reading, with hysteresis: it takes `READINGS_FOR_MOTION` consecutive readings
 * to switch to motion and `READINGS_FOR_DETAIL` to go back; an unclear reading or one confirming the
 * current mode resets the count. That way it doesn't oscillate when scrolling a page or
 * pausing a video for a moment.
 */
export function nextMode(state: ModeState, reading: SendReading, requestedFps: number): ModeState {
  const looks = classifyReading(reading, requestedFps);
  const opposite =
    (state.mode === 'detail' && looks === 'motion') ||
    (state.mode === 'motion' && looks === 'still');
  if (!opposite) return { mode: state.mode, streak: 0 };
  const streak = state.streak + 1;
  const needed = state.mode === 'detail' ? READINGS_FOR_MOTION : READINGS_FOR_DETAIL;
  if (streak < needed) return { mode: state.mode, streak };
  return { mode: state.mode === 'detail' ? 'motion' : 'detail', streak: 0 };
}

/** A simulcast layer: resolution, fps and bitrate cap. */
export interface Layer {
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly bitrate: number;
}

/**
 * The screen's low layer, or null if it goes without one.
 *
 * With **H.264 on hardware** a second small layer goes along (simulcast): H.264 has no
 * temporal layers in the browser, so without it the SFU would have nothing to give whoever is
 * short of network or sees it small, and it would freeze for them. On hardware, the second
 * encoding costs almost nothing, and LiveKit doesn't send it if nobody asks for it (dynacast).
 * Half the height: 720p for 1440p (since 0.0.18; with 540p, whoever doesn't reach the high
 * one's 12 Mbps would drop from 1440p to 540p at once), 540p for 1080p and 360p for 720p. At
 * 30 fps at most.
 *
 * With **VP9**, none: its temporal layers (L1T3) already let the fps drop, and a second
 * software encoding is exactly the CPU that's missing (docs/05).
 *
 * With **AV1**, none either, and not because it can't (in simulcast, with L1T1, it runs on
 * the GPU in both layers): with two layers, LiveKit 1.13.7 doesn't switch whoever doesn't
 * decode AV1 (Safari without hardware AV1, an old iPhone) to the backup codec, and they're
 * left without an image. With one, it does. Measured in October 2026 (docs/05, sharp screen
 * share).
 */
export function lowLayer(quality: VideoQuality, codec: ScreenShareCodec): Layer | null {
  if (codec !== 'h264') return null;
  const fps = Math.min(quality.fps, 30);
  if (quality.height > 1080) return { width: 1280, height: 720, fps, bitrate: 2_000_000 };
  return quality.height >= 1080
    ? { width: 960, height: 540, fps, bitrate: 1_200_000 }
    : { width: 640, height: 360, fps, bitrate: 600_000 };
}

/** The sizes of the qualities that can be chosen (`SCREEN_SHARE_QUALITIES`), from less to more. */
const SIZES = [
  { width: 1280, height: 720 },
  { width: 1920, height: 1080 },
  { width: 2560, height: 1440 },
] as const;

/**
 * The quality it's encoded with: the chosen one (already trimmed to the plan), but without
 * going beyond what's really captured. The capture never upscales a screen smaller than the
 * quality (the browser scales it to what fits in it, it doesn't enlarge it), so a Pro with a
 * 1080p monitor captures at 1080p; and the bitrate cap has to be 1080p60's (8 Mbps), not
 * 1440p60's (12): at 12 Mbps each viewer would cost half again as much without seeing more
 * pixels (docs/06, the cost per viewer and hour).
 *
 * It's measured by pixels, not by height, so that a wide window (2560 × 1000) or a letterboxed
 * ultrawide (2560 × 1072) count as what they are. It goes to the smallest size that contains
 * it, with the chosen one's fps. Without a size (no frame has arrived yet), the chosen one.
 */
export function qualityForCapture(
  quality: VideoQuality,
  capture: { readonly width?: number | undefined; readonly height?: number | undefined },
): VideoQuality {
  const { width, height } = capture;
  if (!width || !height) return quality;
  const pixels = width * height;
  const size = SIZES.find((s) => pixels <= s.width * s.height) ?? SIZES[2];
  if (size.height >= quality.height) return quality;
  return { width: size.width, height: size.height, fps: quality.fps };
}

/**
 * Whether the encoder really in use is a software one, from what the browser says after
 * starting to send (`powerEfficientEncoder`, or the name: `encoderImplementation`). OpenH264
 * is software H.264, and performs worse than VP9: if H.264 lands there, it moves to the next.
 * The same with AV1 in libaom (it happens if it's asked for temporal layers: the GPU's AV1 only
 * encodes L1T1).
 */
export function encodesInSoftware(reading: {
  readonly implementation: string | null;
  readonly powerEfficient: boolean | null;
}): boolean | null {
  if (reading.powerEfficient !== null) return !reading.powerEfficient;
  if (!reading.implementation) return null;
  if (/openh264|libvpx|libaom|software/i.test(reading.implementation)) return true;
  if (/accelerat|mediafoundation|videotoolbox|vaapi|nvenc|external/i.test(reading.implementation)) {
    return false;
  }
  return null;
}

/** A codec from `RTCRtpSender.getCapabilities('video')`. */
export interface OfferedCodec {
  readonly mimeType: string;
  readonly clockRate: number;
  readonly sdpFmtpLine?: string;
}

/** An H.264's `profile-level-id` ("42001f"), in lowercase, or null. */
export function h264Profile(fmtp: string | undefined): string | null {
  const profile = /profile-level-id=([0-9a-f]{6})/i.exec(fmtp ?? '')?.[1];
  return profile ? profile.toLowerCase() : null;
}

/**
 * The codecs to offer for the screen in H.264: only the profiles that run on hardware, and the
 * auxiliary ones (RTX, RED, FEC). Or null if there's none on hardware.
 *
 * It's needed because Chrome doesn't encode every profile on hardware: on an RTX with Chrome
 * 154, 42001f (baseline) goes through NVENC and 42e01f (constrained baseline) through
 * OpenH264, which is software. LiveKit, if offered both, picks 42e01f, and the screen ended up
 * in software (measured in October 2026). Offering only the hardware ones
 * (`RTCRtpTransceiver.setCodecPreferences`), it negotiates one of those.
 */
export function hardwareH264Codecs<C extends OfferedCodec>(
  codecs: readonly C[],
  hardwareProfiles: readonly string[],
): C[] | null {
  const valid = new Set(hardwareProfiles.map((p) => p.toLowerCase()));
  const h264 = codecs.filter(
    (c) =>
      c.mimeType.toLowerCase() === 'video/h264' &&
      valid.has(h264Profile(c.sdpFmtpLine) ?? '') &&
      // Only with fragmentation (packetization-mode=1): without it, each frame has to fit in
      // one packet, and at 1080p it doesn't.
      (c.sdpFmtpLine ?? '').includes('packetization-mode=1'),
  );
  if (h264.length === 0) return null;
  const auxiliary = codecs.filter((c) => /\/(rtx|red|ulpfec|flexfec-03)$/i.test(c.mimeType));
  return [...h264, ...auxiliary];
}

/** The profile of a `profile-level-id`: High (64), Main (4d) or Baseline (42…). */
function h264Family(profile: string): 'high' | 'main' | 'baseline' | null {
  if (profile.startsWith('64')) return 'high';
  if (profile.startsWith('4d')) return 'main';
  if (profile.startsWith('42')) return 'baseline';
  return null;
}

/**
 * Of the H.264 profiles that run on hardware, the ones offered: only those of the best profile
 * (High, otherwise Main, otherwise Baseline), which is the one LiveKit will negotiate.
 *
 * Measured in October 2026 (docs/05, sharp screen share): with NVENC at 1080p60 and 8 Mbps,
 * High gives 0.6 dB more PSNR than Baseline and SSIM 0.76 against 0.72 (CABAC and the 8×8
 * transform, which Baseline doesn't have). Main is almost the same as High. Each encoder
 * announces High with its level (640032 Chrome and Electron 44, 640033 with D3D12, 640020
 * Electron 38), so they're looked for by what's in `getCapabilities`, not by a fixed list. And
 * only one family: if several are offered, LiveKit may keep the worst (it already happened
 * with the two Baselines).
 *
 * The viewer doesn't have to announce High: the SFU forwards H.264 without looking at the
 * profile, and Chrome, Edge and Firefox (tested with Firefox 155, which only announces
 * Baseline) decode it the same; Safari decodes High with VideoToolbox.
 */
export function h264ProfilesToOffer(hardwareProfiles: readonly string[]): string[] {
  const profiles = hardwareProfiles.map((p) => p.toLowerCase());
  for (const family of ['high', 'main', 'baseline'] as const) {
    const theirs = profiles.filter((p) => h264Family(p) === family);
    if (theirs.length > 0) return theirs;
  }
  return [];
}

/** What's asked of `publishTrack` according to the codec, without what depends on livekit-client. */
export interface PublishOptions {
  readonly videoCodec: ScreenShareCodec;
  /**
   * The backup codec for whoever doesn't decode the main one (`backupCodec`), or null: with
   * end-to-end encryption there's none (livekit-client doesn't encrypt them).
   */
  readonly backupCodec: 'vp8' | 'h264' | null;
  /** Whether it goes in simulcast (rid), and with which low layer (null: a single layer). */
  readonly simulcast: boolean;
  readonly lowLayer: Layer | null;
  /** `scalabilityMode` (with VP9 and AV1), or null. */
  readonly scalabilityMode: 'L1T1' | 'L1T3' | null;
}

/**
 * How each codec is published (docs/05, sharp screen share):
 *
 * - **AV1**: `simulcast: true` with `L1T1` and no low layer. It's the way for it to run on the
 *   GPU: without simulcast, livekit-client forces `L1T3` on screens, and the GPU's AV1 (Media
 *   Foundation or D3D12) doesn't do three temporal layers: Chrome falls back to libaom, in
 *   software, at 40 fps. With a single layer (see `lowLayer`). Backup in **H.264**, which runs
 *   on the GPU: VP8 would be software at 1080p60, and in parallel too.
 * - **H.264**: simulcast with the low layer; VP8 backup (almost nobody needs it).
 * - **VP9**: a single quality with temporal layers (`L1T3`); VP8 backup.
 *
 * Encrypted (all of them, since 0.0.16), always H.264 (see `chooseCodec`) and **without
 * backup**: livekit-client wouldn't publish it (it doesn't encrypt backups), and asking for it
 * only confuses.
 */
export function publishOptions(
  codec: ScreenShareCodec,
  quality: VideoQuality,
  { encrypted = false }: { readonly encrypted?: boolean } = {},
): PublishOptions {
  if (encrypted) {
    const low = lowLayer(quality, 'h264');
    return {
      videoCodec: 'h264',
      backupCodec: null,
      simulcast: low !== null,
      lowLayer: low,
      scalabilityMode: null,
    };
  }
  if (codec === 'av1') {
    return {
      videoCodec: 'av1',
      backupCodec: 'h264',
      simulcast: true,
      lowLayer: null,
      scalabilityMode: 'L1T1',
    };
  }
  const low = lowLayer(quality, codec);
  return {
    videoCodec: codec,
    backupCodec: 'vp8',
    simulcast: low !== null,
    lowLayer: low,
    scalabilityMode: codec === 'vp9' ? 'L1T3' : null,
  };
}
