/**
 * This client's voice connection (docs/05).
 *
 * Who is in which channel arrives through the gateway and lives in `gateway-store`; this is
 * the rest: my connection to LiveKit, my microphone and what I hear. `livekit-client` weighs
 * its share and is only downloaded on first joining a voice channel.
 *
 * What the plan rules (bitrate) and the mandatory consumption settings —DTX, adaptive
 * stream, dynacast— are fixed here when creating the room, they aren't optional.
 */
import type { ScreenNotice } from '@klang/client/gateway';
import { useGatewayStore } from '@klang/client/gateway-store';
import {
  stopwatch,
  prepareJoin,
  stepTimings,
  type Stopwatch,
  type Step,
} from '@klang/client/voice-join';
import {
  NO_WARNINGS,
  withWarning,
  type VoiceWarnings,
  type WarningSource,
} from '@klang/client/voice-warnings';
import {
  cameraBitrate,
  screenShareBitrate,
  browserButtonFromKeybind,
  SCREEN_SHARE_QUALITIES,
  pickScreenShareQuality,
  ErrorCode,
  getEntitlements,
  type QualityId,
  type RequestVoiceToken,
  platform,
  type VideoQuality,
  type VideoMeasurement,
  type QualityReportResponse,
  type VoiceState,
  type VoiceStateEvent,
  type VoiceToken,
} from '@klang/shared';
import type {
  AudioCaptureOptions,
  LocalAudioTrack,
  LocalTrack,
  LocalVideoTrack,
  RemoteAudioTrack,
  Room,
  Track as LiveKitTrack,
} from 'livekit-client';
import { create } from 'zustand';

import { formatter } from '../i18n/format.js';
import { translate } from '../i18n/index.js';

import { ApiRequestError, api } from './api.js';
import {
  onOutputChange,
  outputContext,
  contextCanChooseOutput,
  chosenOutput,
} from './audio-output.js';
import { registerDeafened } from './desktop.js';
import { encodingCapabilities } from './encoders.js';
import { LIVEKIT_URL } from './env.js';
import { useLocalGame } from './games.js';
import { gateway } from './gateway.js';
import { pickSuppression, type AppliedFilter } from './noise-suppression.js';
import type { KeyExchangeState, KeyExchange } from './room-e2ee.js';
import { recentlyChosenSource } from './screen-source.js';
import {
  SEND_READING_INTERVAL_MS as STREAM_READ_INTERVAL_MS,
  modeSettings,
  qualityForCapture,
  hardwareH264Codecs,
  encodesInSoftware,
  chooseCodec,
  initialMode,
  publishOptions,
  h264ProfilesToOffer,
  nextMode,
  type ModeSettings,
  type EncodingCapabilities,
  type ScreenShareCodec,
  type ModeState,
  type ScreenMode,
} from './screen-stream.js';
import {
  WITNESS_INTERVAL_MS,
  CAMERA_RULES,
  QualityWitness,
  type ReceiveSample,
} from './screen-witness.js';
import { playSound } from './sounds.js';
import { readItem } from './stored-item.js';
import { useSubscription } from './subscription.js';
import { soundForPeer, soundForScreenShare, soundForPushToTalk } from './voice-sounds.js';
import { Speaker } from './volume-boost.js';
import { storedPercentage, volumeOutput, NORMAL_VOLUME } from './volume.js';
import { registerReloadBlocker } from './web-reload.js';

export type VoiceConnection = 'out' | 'connecting' | 'connected' | 'reconnecting';

interface VoiceConnectionState {
  readonly connection: VoiceConnection;
  readonly guildId: string | null;
  readonly channelId: string | null;
  /** Why it couldn't join or it dropped, to show it. */
  readonly error: string | null;
  /**
   * Something going wrong that hasn't happened yet: your screen or camera above your plan,
   * before it's withdrawn. In amber, like what goes wrong in the voice; once withdrawn it's
   * an `error`, in red (docs/08, voice bar). One per source: the camera's doesn't wipe or
   * overwrite the screen's, and each goes when its own share stops or is withdrawn.
   */
  readonly warnings: VoiceWarnings;
  /**
   * The error is that this tab is from an older version (`CLIENT_OUTDATED`, docs/05): the
   * reload button goes with the notice.
   */
  readonly needsReload: boolean;
  /**
   * Who in the call (ids) doesn't have their encryption key here yet or fails to decrypt
   * (docs/05, end-to-end encryption): their card says "Encrypting…".
   */
  readonly peersWithoutKey: ReadonlySet<string>;
  /** The person chooses it and it's remembered between calls, as in Discord. */
  readonly muted: boolean;
  readonly deafened: boolean;
  /** Without microphone access, you're inside only to listen. */
  readonly noMicrophone: boolean;
  /** Who is speaking now (ids), according to the SFU: without analysing audio here. */
  readonly speaking: ReadonlySet<string>;
  /** With push to talk: whether the key is pressed. */
  readonly pttPressed: boolean;
  /**
   * The microphone processing the browser does. It goes per device (in this browser) and not
   * in the account: it depends on whether you wear headphones or use speakers.
   */
  readonly echoCancellation: boolean;
  readonly autoGain: boolean;
  /**
   * The noise filter that's really on the published track (not just requested): RNNoise or
   * none.
   */
  readonly filter: AppliedFilter;
  /** The browser doesn't let anything sound until something is clicked (happens on reload). */
  readonly audioBlocked: boolean;
  /**
   * Whether someone can be raised above 100 % here (docs/05, per-person volume):
   * it needs Web Audio and that it goes out through the chosen device.
   */
  readonly boostAvailable: boolean;
  /** Whether I'm sharing my screen. */
  readonly sharing: boolean;
  /** Whose screen I'm watching (id), or nobody's. */
  readonly watching: string | null;
  /** Goes up every time a screen arrives or leaves: so the viewer repaints. */
  readonly screensVersion: number;
  /** Whether my camera is on (only in DM and group calls). */
  readonly cameraOn: boolean;
  /** Goes up every time a camera arrives, leaves or changes: to repaint the tiles. */
  readonly camerasVersion: number;
  /** The plan it joined with: it rules the camera's quality. */
  readonly tier: number;
  /**
   * The channel whose call panel is in view (DM or group). There the screens are seen inside
   * the panel, and the floating viewer moves aside so as not to cover it.
   */
  readonly callPanelChannel: string | null;
  /**
   * Whether a screen's viewer is large, covering the page: then what's underneath is `inert`
   * (layout.tsx), so it doesn't get focus nor take what's typed.
   */
  readonly viewerCovers: boolean;
  /**
   * Whether the voice channel's chat is open next to the screen, in the viewer (docs/05,
   * text in voice channels). It stays that way for the next screen opened.
   */
  readonly chatInViewer: boolean;
  /** The screen quality the person chose (remembered). It's used if the plan allows it. */
  readonly chosenQuality: QualityId;
  /** The one being sent now, while sharing. */
  readonly currentQuality: VideoQuality | null;
  /**
   * How my screen is sent, while sharing: the chosen codec, whether hardware was expected and
   * the current mode (docs/05, screen share codec and mode). The system decides it;
   * it's shown in the network panel's debug data.
   */
  readonly stream: {
    readonly codec: ScreenShareCodec;
    readonly hardware: boolean;
    readonly mode: ScreenMode;
  } | null;
}

/** A yes/no stored in this browser; `fallback` if nothing is stored. */
const readBool = (key: string, fallback = false): boolean => {
  try {
    const stored = readItem(localStorage, key);
    return stored === null ? fallback : stored === '1';
  } catch {
    return fallback;
  }
};
const writeBool = (key: string, value: boolean): void => {
  try {
    localStorage.setItem(key, value ? '1' : '0');
  } catch {
    // Without storage, it's forgotten on reload. Nothing else.
  }
};

const NOBODY: ReadonlySet<string> = new Set();

const QUALITY_KEY = 'klang:screen:quality';
function readQuality(): QualityId {
  try {
    const stored = readItem(localStorage, QUALITY_KEY);
    const valid = SCREEN_SHARE_QUALITIES.find((c) => c.id === stored);
    // By default, the best: the plan trims it to what it allows.
    return valid?.id ?? '1440p60';
  } catch {
    return '1440p60';
  }
}

/**
 * How long it waits, when LiveKit kicks me out of the room, to know whether a moderator has
 * moved me (and then the new channel is joined) or disconnected me.
 */
const MOVE_WAIT_MS = 1000;

/** How long it waits to close the viewer of a withdrawn screen, in case it comes back in another codec. */
const CODEC_SWITCH_GRACE_MS = 1500;

export const useVoice = create<VoiceConnectionState>(() => ({
  connection: 'out',
  guildId: null,
  channelId: null,
  error: null,
  warnings: NO_WARNINGS,
  needsReload: false,
  peersWithoutKey: NOBODY,
  muted: readBool('klang:voice:muted'),
  deafened: readBool('klang:voice:deafened'),
  noMicrophone: false,
  speaking: NOBODY,
  pttPressed: false,
  echoCancellation: readBool('klang:voice:echo-cancellation', true),
  // The browser's automatic gain, off by default (October 2026): in Chrome it raises and lowers
  // the system microphone volume and it's heard as pumping. Whoever turned it on by hand keeps it.
  autoGain: readBool('klang:voice:auto-gain', false),
  filter: null,
  audioBlocked: false,
  // What's known without asking the browser; `checkOutput` refines it.
  boostAvailable:
    typeof AudioContext !== 'undefined' && (contextCanChooseOutput() || chosenOutput() === null),
  sharing: false,
  watching: null,
  screensVersion: 0,
  cameraOn: false,
  camerasVersion: 0,
  tier: 0,
  callPanelChannel: null,
  viewerCovers: false,
  chatInViewer: false,
  chosenQuality: readQuality(),
  currentQuality: null,
  stream: null,
}));

// An old web doesn't reload itself in the middle of a call (web-reload.ts).
registerReloadBlocker(() => useVoice.getState().connection !== 'out');

let room: Room | null = null;
/** Which LiveKit server the current room connected to (for the network panel). */
let roomUrl = '';
/** The key exchange of the current room's encryption (room-e2ee.ts). */
let roomE2ee: KeyExchange | null = null;

/**
 * How the call's end-to-end encryption is going (docs/05), for the debug data of the
 * "Voice connection" panel: the key I encrypt with, how many times it has changed and of how
 * many I already have theirs. Null outside a call.
 */
export function e2eeState(): KeyExchangeState | null {
  return roomE2ee?.state() ?? null;
}

/**
 * The current LiveKit room, connected or connecting, and its URL: to read its network stats
 * (network-sampling.ts). `null` outside a call.
 */
export function connectedRoom(): { readonly room: Room; readonly url: string } | null {
  return room === null ? null : { room, url: roomUrl };
}
/** Each join attempt carries its number: if it arrives late, it's discarded. */
let attempt = 0;
/**
 * What sounds from each received audio track, by its `sid`: its `<audio>` and, above 100 %,
 * its Web Audio chain (volume-boost.ts).
 */
interface TrackSpeaker {
  readonly speaker: Speaker;
  readonly userId: string;
  /** Whether it's their screen's sound (with its own volume) and not their voice. */
  readonly screen: boolean;
}
const speakers = new Map<string, TrackSpeaker>();
/** Whether a track is the screen share one (`source` is a livekit-client enum). */
const isScreenShare = (source: string): boolean => source === 'screen_share';

/** The screen being received from each person (only from whoever is watched). */
const screenTracks = new Map<string, LiveKitTrack>();
/** The camera being received from each person. */
const cameraTracks = new Map<string, LiveKitTrack>();
/** Whether a track is the camera one. */
const isCamera = (source: string): boolean => source === 'camera';

// --- Per-person volume: remembered in this browser ---

/** A person's volume (0-500 %, docs/05). What was stored before (0-100) applies the same. */
export function volumeOf(userId: string): number {
  return readPercentage(`klang:voice:volume:${userId}`);
}

/** Their screen's sound's, separately: lowering who talks doesn't lower their video, nor the other way round. */
export function screenVolumeOf(userId: string): number {
  return readPercentage(`klang:voice:screen-volume:${userId}`);
}

function readPercentage(key: string): number {
  try {
    return storedPercentage(readItem(localStorage, key));
  } catch {
    return NORMAL_VOLUME;
  }
}

/** Whether someone is stored above 100 % in this browser. */
function anyAboveNormal(): boolean {
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (
        (key?.startsWith('klang:voice:volume:') || key?.startsWith('klang:voice:screen-volume:')) &&
        storedPercentage(localStorage.getItem(key)) > NORMAL_VOLUME
      ) {
        return true;
      }
    }
  } catch {
    // Without storage there's nothing stored.
  }
  return false;
}

function writePercentage(key: string, percentage: number): void {
  try {
    localStorage.setItem(key, String(percentage));
  } catch {
    // It applies anyway; it just won't be remembered.
  }
}

export function setVolume(userId: string, percentage: number): void {
  writePercentage(`klang:voice:volume:${userId}`, percentage);
  applyVolume(userId);
}

export function setScreenVolume(userId: string, percentage: number): void {
  writePercentage(`klang:voice:screen-volume:${userId}`, percentage);
  applyVolume(userId);
}

/** What's heard from someone: one speaker per track (their voice and their screen's sound). */
function applyToSpeaker(theirs: TrackSpeaker): void {
  const general = useGatewayStore.getState().settings?.outputVolume ?? NORMAL_VOLUME;
  const percentage = theirs.screen ? screenVolumeOf(theirs.userId) : volumeOf(theirs.userId);
  const wanted = volumeOutput(percentage, general, useVoice.getState().boostAvailable);
  if (wanted.route === 'element') {
    theirs.speaker.apply(wanted, null);
    return;
  }
  // Above 100 %, Web Audio. If the browser doesn't let the context sound yet (without a click
  // on the page), at 100 % through the element meanwhile, instead of in silence: when it
  // starts, `onOutputChange` applies it again.
  const context = outputContext();
  theirs.speaker.apply(
    context?.state === 'running' ? wanted : { route: 'element', volume: 1 },
    context,
  );
}

function applyVolume(userId: string): void {
  for (const theirs of speakers.values()) if (theirs.userId === userId) applyToSpeaker(theirs);
}

function applyAllVolumes(): void {
  for (const theirs of speakers.values()) applyToSpeaker(theirs);
}

// The output context starts (the browser now lets it sound) or stops: whoever is above 100 %
// moves to Web Audio, or goes back to their element.
onOutputChange(applyAllVolumes);

/**
 * Whether it can go above 100 % here: it needs Web Audio and that its output goes where the
 * voices go. If the context doesn't let choose a device (Firefox, Safari) and one that exists
 * here has been chosen, Web Audio would sound through another: then, 100 % at most. With the
 * system's, or with one chosen in another browser that isn't here (the voices then also sound
 * through the system's), yes.
 */
let chosenOutputMissing = false;
function canBoost(): boolean {
  if (typeof AudioContext === 'undefined') return false;
  return contextCanChooseOutput() || chosenOutput() === null || chosenOutputMissing;
}

/** `navigator.mediaDevices`, which doesn't exist outside HTTPS (nor in Node tests). */
const browserMediaDevices = (): MediaDevices | undefined =>
  (navigator as { mediaDevices?: MediaDevices }).mediaDevices;

let outputCheck = 0;
/** Checks whether the chosen output is in this browser (only needed without `setSinkId`). */
async function checkOutput(): Promise<void> {
  const thisCheck = ++outputCheck;
  const chosen = chosenOutput();
  const mediaDevices = browserMediaDevices();
  if (chosen !== null && !contextCanChooseOutput() && mediaDevices) {
    const devices = await mediaDevices.enumerateDevices().catch(() => []);
    if (thisCheck !== outputCheck) return;
    chosenOutputMissing = !devices.some((d) => d.kind === 'audiooutput' && d.deviceId === chosen);
  }
  const boost = canBoost();
  if (boost !== useVoice.getState().boostAvailable) {
    useVoice.setState({ boostAvailable: boost });
    applyAllVolumes();
  }
}

useGatewayStore.subscribe((state, previous) => {
  if (state.settings?.outputDeviceId !== previous.settings?.outputDeviceId) void checkOutput();
});
browserMediaDevices()?.addEventListener('devicechange', () => {
  void checkOutput();
});

// --- Microphone ---

/**
 * How the microphone is captured: the chosen device and the browser's processing. The call
 * and the microphone test in the settings use it, so that what you hear when testing is
 * exactly what the others hear.
 */
export function audioCaptureOptions(): {
  deviceId?: string;
  noiseSuppression: boolean;
  echoCancellation: boolean;
  autoGainControl: boolean;
  channelCount: number;
  sampleRate: number;
} {
  const settings = useGatewayStore.getState().settings;
  const { echoCancellation: echo, autoGain } = useVoice.getState();
  return {
    ...(settings?.inputDeviceId ? { deviceId: settings.inputDeviceId } : {}),
    // With RNNoise, the browser's is turned off: both at once step on each other and the voice
    // comes out metallic. It's only used if RNNoise couldn't load.
    noiseSuppression: (settings?.noiseSuppression ?? true) && rnnoiseUnavailable,
    echoCancellation: echo,
    autoGainControl: autoGain,
    // The voice, in mono: a stereo microphone without processing arrived with two channels and
    // lost volume when published in mono (see noise.ts).
    channelCount: 1,
    // At 48 kHz, Opus's and RNNoise's: without resampling along the way.
    sampleRate: 48_000,
  };
}

/** The id of the outgoing microphone track (the already filtered one), for the network panel. */
export function microphoneTrackId(): string | null {
  return microphoneTrack()?.mediaStreamTrack.id ?? null;
}

/** The published microphone track, if there is one. */
function microphoneTrack(): LocalAudioTrack | undefined {
  const track = room?.localParticipant.getTrackPublication(
    'microphone' as Parameters<Room['localParticipant']['getTrackPublication']>[0],
  )?.track;
  return track as LocalAudioTrack | undefined;
}

/**
 * Microphone and filter changes go one at a time: two switches in a row stepped on each
 * other, and RNNoise takes its time to load the first time.
 */
let captureQueue: Promise<void> = Promise.resolve();

/**
 * Reopens the microphone with the current capture, without leaving the call: on changing
 * microphone or processing it's noticed at once, not "on joining again".
 *
 * With RNNoise on, restarting the track failed (the processor stayed hooked to the old one):
 * first the filter is removed, then it restarts and finally it's put back if it applies.
 */
function applyCapture(): Promise<void> {
  captureQueue = captureQueue.then(async () => {
    const track = microphoneTrack();
    if (!track) return;
    try {
      if (appliedFilter) {
        await track.stopProcessor();
        appliedFilter = null;
        useVoice.setState({ filter: null });
      }
      await track.restartTrack(audioCaptureOptions());
    } catch (error) {
      console.warn('Could not reopen the microphone.', error);
      useVoice.setState({
        error: translate('notices.micSwitchFailed', { ns: 'voice' }),
      });
    }
    await adjustFilterNow();
  });
  return captureQueue;
}

// --- Noise suppression: RNNoise for everyone ---

/** Whether RNNoise couldn't load in this browser: the browser's is used. */
let rnnoiseUnavailable = false;
let appliedFilter: AppliedFilter = null;
/** RNNoise works at 48 kHz: its own context, shared while the page lasts. */
let rnnoiseAudioContext: AudioContext | null = null;

/** Whether the microphone test in Settings goes through RNNoise, like the call. */
export function usesRnnoise(): boolean {
  return (useGatewayStore.getState().settings?.noiseSuppression ?? true) && !rnnoiseUnavailable;
}

/** Which filter applies now to the microphone track. */
function wantedFilter(): AppliedFilter {
  const suppression = pickSuppression({
    enabled: useGatewayStore.getState().settings?.noiseSuppression ?? true,
    rnnoiseUnavailable,
  });
  return suppression === 'rnnoise' ? suppression : null;
}

/**
 * RNNoise's audio context, at 48 kHz (RNNoise's and Opus's rate: without resampling twice).
 * It's suspended on leaving voice so the audio thread doesn't stay awake with nothing to do,
 * and resumed on coming back.
 */
function rnnoiseContext(): AudioContext {
  rnnoiseAudioContext ??= new AudioContext({ sampleRate: 48_000, latencyHint: 'interactive' });
  // Always, even if it says `running`: if suspending it was just requested (on releasing the
  // previous room), the state hasn't changed yet, and the orders are carried out in order.
  void rnnoiseAudioContext.resume().catch(() => undefined);
  return rnnoiseAudioContext;
}

/**
 * RNNoise's expensive part, done before it's needed: the module, the wasm and the worklet in
 * its context. On joining voice it goes at the same time as the token (docs/05).
 */
async function prepareRnnoiseModule(): Promise<void> {
  const noise = await import('./noise.js');
  await noise.prepareRnnoise(rnnoiseContext());
}

/** Puts RNNoise on a microphone track, published or not yet published. */
async function applyRnnoise(track: LocalAudioTrack): Promise<void> {
  const noise = await import('./noise.js');
  track.setAudioContext(rnnoiseContext());
  await track.setProcessor(noise.noiseFilter());
}

/** Puts on or removes the filter from the microphone track. Always through the queue. */
function adjustFilter(): Promise<void> {
  // A failure can't jam the queue: whatever comes behind has to go through anyway.
  captureQueue = captureQueue.then(adjustFilterNow).catch((error: unknown) => {
    console.warn('Noise suppression: could not adjust the filter.', error);
  });
  return captureQueue;
}

/** What `adjustFilter` does, to call it from inside the queue. */
async function adjustFilterNow(): Promise<void> {
  const track = microphoneTrack();
  if (!track) return;
  const wanted = wantedFilter();
  if (wanted === appliedFilter) return;

  try {
    if (wanted === 'rnnoise') {
      await applyRnnoise(track);
    } else {
      await track.stopProcessor();
    }
    appliedFilter = wanted;
    useVoice.setState({ filter: wanted });
  } catch (error) {
    // Without AudioWorklet or without wasm: the browser's, which is something. It's left said
    // in the console: if it happens in production, it's the first thing to look at.
    console.warn('Noise suppression: RNNoise could not be applied; using the browser one.', error);
    rnnoiseUnavailable = true;
    appliedFilter = null;
    useVoice.setState({ filter: null });
    // Without RNNoise, the browser's suppression: the track is reopened with it. Directly and
    // not through the queue, which is where this is called from.
    await microphoneTrack()
      ?.restartTrack(audioCaptureOptions())
      .catch(() => undefined);
  }
}

export function setProcessing(change: { echoCancellation?: boolean; autoGain?: boolean }): void {
  if (change.echoCancellation !== undefined)
    writeBool('klang:voice:echo-cancellation', change.echoCancellation);
  if (change.autoGain !== undefined) writeBool('klang:voice:auto-gain', change.autoGain);
  useVoice.setState({
    ...(change.echoCancellation === undefined ? {} : { echoCancellation: change.echoCancellation }),
    ...(change.autoGain === undefined ? {} : { autoGain: change.autoGain }),
  });
  void applyCapture();
}

// Changing the microphone, the output, noise suppression, the general volume or push to talk
// in the settings also applies to the ongoing call: here, in another tab of this browser (the
// devices and the talk key are this machine's, @klang/client/voice-devices) or, what's in the account, in
// another session (`USER_SETTINGS_UPDATE`).
useGatewayStore.subscribe((state, previousState) => {
  const now = state.settings;
  const previous = previousState.settings;
  if (!now || !previous || !room) return;
  if (
    now.inputDeviceId !== previous.inputDeviceId ||
    now.noiseSuppression !== previous.noiseSuppression
  ) {
    void applyCapture();
  }
  if (now.outputDeviceId !== previous.outputDeviceId) {
    void room.switchActiveDevice('audiooutput', now.outputDeviceId ?? 'default');
  }
  // The general volume multiplies each person's: without this, it only applied to whoever
  // joined afterwards.
  if (now.outputVolume !== previous.outputVolume) {
    for (const userId of room.remoteParticipants.keys()) applyVolume(userId);
  }
  // Turning push to talk on closes the microphone until it's pressed; turning it off opens it.
  if (now.pttEnabled !== previous.pttEnabled) void adjustMicrophone();
});

function pushToTalk(): boolean {
  return useGatewayStore.getState().settings?.pttEnabled ?? false;
}

/**
 * Whether nothing prevents the microphone from opening: neither you (muted, deafened), nor a
 * moderator (LiveKit wouldn't allow it either), nor the lack of a microphone.
 */
function microphoneCanOpen(): boolean {
  const { muted, deafened, noMicrophone } = useVoice.getState();
  const moderated = myVoiceState()?.mute ?? false;
  return !noMicrophone && !moderated && !muted && !deafened;
}

/**
 * Opens or closes the microphone as it applies. The track is never unpublished: it's muted.
 * Publishing it again on each press adds 200-300 ms and eats the first syllables (docs/05).
 */
async function adjustMicrophone(): Promise<void> {
  if (!room) return;
  const { pttPressed: pressed, noMicrophone } = useVoice.getState();
  if (noMicrophone) return;
  const open = microphoneCanOpen() && (!pushToTalk() || pressed);
  try {
    await room.localParticipant.setMicrophoneEnabled(open);
    await adjustFilter();
  } catch {
    useVoice.setState({
      noMicrophone: true,
      error: translate('notices.listenOnly', { ns: 'voice' }),
    });
  }
}

/**
 * What's downloaded from each person. Nothing is automatic: everyone's microphone (except
 * deafened, which isn't heard nor paid for), and the screen only of whoever you're watching. A
 * screen is megabits per second: downloading them all without watching them was the bill
 * docs/05 says must be avoided.
 */
let leaveWait: ReturnType<typeof setTimeout> | null = null;

/**
 * The server has taken me out of my channel (through the gateway, or kicking me out of the
 * LiveKit room). A moderator may have moved me —and then my state shows up right away in
 * another channel, and it's joined— or disconnected me. It waits a moment to know before
 * taking the call as over.
 */
function afterRemovedFromChannel(): void {
  if (leaveWait !== null) return;
  useVoice.setState({ connection: 'reconnecting' });
  const thisAttempt = attempt;
  leaveWait = setTimeout(() => {
    leaveWait = null;
    // Meanwhile somewhere else has already been joined (the listener saw the move).
    if (attempt !== thisAttempt) return;
    const mine = myVoiceState();
    const { channelId, tier } = useVoice.getState();
    if (mine && mine.channelId !== channelId) {
      void joinVoice(mine.guildId, mine.channelId, tier);
      return;
    }
    // Still signed up in the same channel and with the room alive: false alarm.
    if (mine && room) {
      useVoice.setState({ connection: 'connected' });
      return;
    }
    forgetRoom();
    playSound('leave');
    attempt++;
    releaseRoom();
    useVoice.setState({
      connection: 'out',
      guildId: null,
      channelId: null,
      speaking: NOBODY,
      error: translate('notices.disconnected', { ns: 'voice' }),
    });
  }, MOVE_WAIT_MS);
}

/**
 * On joining another channel (a move already resolved) or leaving, the pending wait is
 * superfluous: if it stayed set, a disconnection arriving right after would be ignored.
 */
function cancelLeaveWait(): void {
  if (leaveWait !== null) clearTimeout(leaveWait);
  leaveWait = null;
}

/** My voice state according to the server: what a moderator may have set on me is there. */
function myVoiceState(): VoiceState | undefined {
  const { guildId } = useVoice.getState();
  const me = useGatewayStore.getState().user?.id;
  if (guildId === null || me === undefined) return undefined;
  return useGatewayStore.getState().voiceStates[guildId]?.[me];
}

// Deafened, a message doesn't sound either (desktop.ts): you've asked to hear nothing.
registerDeafened(() => useVoice.getState().deafened || (myVoiceState()?.deaf ?? false));

function adjustSubscriptions(): void {
  if (!room) return;
  const { watching } = useVoice.getState();
  // Deafened by me or by a moderator: nothing that sounds is downloaded.
  const deafened = useVoice.getState().deafened || (myVoiceState()?.deaf ?? false);
  for (const participant of room.remoteParticipants.values()) {
    const watched = watching === participant.identity;
    for (const publication of participant.trackPublications.values()) {
      // `source` is a livekit-client enum; it's compared by its value, which is stable.
      const source: string = publication.source;
      // The cameras, always: there are only any in small calls (DM and group), and adaptive
      // stream stops sending the one of whoever doesn't have their tile in view.
      const wanted =
        source === 'microphone'
          ? !deafened
          : source === 'camera'
            ? true
            : source === 'screen_share'
              ? watched
              : source === 'screen_share_audio'
                ? watched && !deafened
                : false;
      if (publication.isSubscribed !== wanted) publication.setSubscribed(wanted);
    }
  }
}

function notifyGateway(): void {
  const { guildId, channelId, muted, deafened } = useVoice.getState();
  if (guildId === null || channelId === null) return;
  gateway.updateVoiceState({ guildId, channelId, selfMute: muted, selfDeaf: deafened });
}

// --- Joining and leaving ---

// --- Who is speaking ---

/**
 * Level (linear RMS, 0-1) from which someone is speaking: about -36 dB. It's measured with the
 * stats of the `RTCRtpReceiver` / `RTCRtpSender` itself (docs/05): without analysing audio
 * here and without waiting for the SFU, which groups and smooths and arrived late.
 */
const VOICE_THRESHOLD = 0.015;
/** What still counts as speaking after the last syllable: without flickering. */
const HOLD_MS = 250;
const SPEAKING_INTERVAL_MS = 80;

let speakingMeter: ReturnType<typeof setInterval> | null = null;
const lastHeard = new Map<string, number>();

/** Accumulated energy per source in the last reading, to measure only what's in between. */
const previousEnergy = new Map<string, { energy: number; duration: number }>();

/**
 * The level (linear RMS) of what has sounded since the last reading, from the energy the
 * browser itself counts (`totalAudioEnergy`): exact, cheap and without Web Audio. With DTX, in
 * silence it doesn't advance and gives 0.
 */
function levelSince(
  key: string,
  line: { totalAudioEnergy?: number; totalSamplesDuration?: number },
): number {
  const energy = line.totalAudioEnergy ?? 0;
  const duration = line.totalSamplesDuration ?? 0;
  const previous = previousEnergy.get(key);
  previousEnergy.set(key, { energy, duration });
  if (!previous || duration <= previous.duration) return 0;
  return Math.sqrt((energy - previous.energy) / (duration - previous.duration));
}

interface AudioStatsLine {
  type?: string;
  kind?: string;
  totalAudioEnergy?: number;
  totalSamplesDuration?: number;
}

async function measureSpeaking(): Promise<void> {
  const current = room;
  if (!current) return;
  const now = performance.now();

  const readings: Promise<void>[] = [];
  for (const participant of current.remoteParticipants.values()) {
    for (const publication of participant.audioTrackPublications.values()) {
      const receiver = (publication.track as { receiver?: RTCRtpReceiver } | undefined)?.receiver;
      if (!receiver || publication.isMuted) continue;
      // Above 100 % their `<audio>` is silenced and Chrome stops counting the energy at the
      // receiver (it counts it after the element's volume): the level, from Web Audio, before
      // the gain (volume-boost.ts).
      const direct = speakers.get(publication.trackSid)?.speaker.level() ?? null;
      if (direct !== null) {
        if (direct > VOICE_THRESHOLD) lastHeard.set(participant.identity, now);
        continue;
      }
      readings.push(
        receiver.getStats().then((report) => {
          report.forEach((line: AudioStatsLine) => {
            if (line.type !== 'inbound-rtp' || line.kind !== 'audio') return;
            if (levelSince(`r:${participant.identity}`, line) > VOICE_THRESHOLD) {
              lastHeard.set(participant.identity, now);
            }
          });
        }),
      );
    }
  }

  // Me: what I send, already through the noise filter.
  const mine = microphoneTrack();
  if (mine?.sender && !mine.isMuted) {
    readings.push(
      mine.sender.getStats().then((report) => {
        report.forEach((line: AudioStatsLine) => {
          if (line.type !== 'media-source' || line.kind !== 'audio') return;
          if (levelSince('me', line) > VOICE_THRESHOLD) {
            lastHeard.set(current.localParticipant.identity, now);
          }
        });
      }),
    );
  }
  await Promise.allSettled(readings);

  const speaking = new Set(
    [...lastHeard].filter(([, when]) => now - when < HOLD_MS).map(([id]) => id),
  );
  const before = useVoice.getState().speaking;
  // It only repaints if something changes: this runs twelve times per second.
  if (speaking.size !== before.size || [...speaking].some((id) => !before.has(id))) {
    useVoice.setState({ speaking });
  }
}

function startMeasuring(): void {
  stopMeasuring();
  speakingMeter = setInterval(() => {
    void measureSpeaking();
  }, SPEAKING_INTERVAL_MS);
  witnessTimer = setInterval(() => {
    void watchAsWitness();
  }, WITNESS_INTERVAL_MS);
}

function stopMeasuring(): void {
  if (speakingMeter) clearInterval(speakingMeter);
  speakingMeter = null;
  if (witnessTimer) clearInterval(witnessTimer);
  witnessTimer = null;
  screenWitness.forget();
  cameraWitness.forget();
  lastHeard.clear();
  previousEnergy.clear();
}

// --- The quality of the screen and the cameras I watch (docs/05, enforced screen share
// quality and enforced camera quality) ---

/** What I measure of the screen I'm watching, and what the API says they can send. */
const screenWitness = new QualityWitness();
/** The same with the cameras reaching me (in a DM or group call): all of them. */
const cameraWitness = new QualityWitness(CAMERA_RULES);
let witnessTimer: ReturnType<typeof setInterval> | null = null;
/** Which stream (`source:userId`) has a report on its way: no other is sent until it answers. */
const reporting = new Set<string>();

/**
 * Until when I can't turn the camera on again (ms), because the server withdrew it for going
 * above my plan: `CAMERA_REVOKED` says so and, on joining, the token
 * (`cameraSuspendedUntil`). Meanwhile, the token doesn't carry it: this is to say why.
 */
let cameraRevokedUntil: number | null = null;

interface ReceiveStatsLine {
  type?: string;
  kind?: string;
  timestamp?: number;
  bytesReceived?: number;
  framesDecoded?: number;
  frameWidth?: number;
  frameHeight?: number;
}

/**
 * A round of readings (every `WITNESS_INTERVAL_MS`): the receiver of the screen I watch and
 * that of each camera reaching me turned on, all at once. With each 20 s window, if the
 * average goes beyond what that person can send (or beyond 720p30, if it isn't known yet), the
 * API is told. Only the viewer measures, never the sender: a modified client isn't going to
 * accuse itself.
 */
async function watchAsWitness(): Promise<void> {
  const { watching } = useVoice.getState();
  screenWitness.keepOnly(watching);
  // A camera turned off is still published but sends nothing: its window is released, and if
  // it's turned on again a new one starts.
  const turnedOn = [...cameraTracks].filter(([, track]) => !track.isMuted);
  cameraWitness.keepOnly(new Set(turnedOn.map(([userId]) => userId)));
  if (!room) return;
  const readings: Promise<void>[] = [];
  if (watching !== null) {
    readings.push(readOne(screenWitness, watching, screenTracks.get(watching)));
  }
  for (const [userId, track] of turnedOn) {
    readings.push(readOne(cameraWitness, userId, track));
  }
  await Promise.allSettled(readings);
}

/** Reads the receiver of a track reaching me and records it with its witness. */
async function readOne(
  witness: QualityWitness,
  userId: string,
  track: LiveKitTrack | undefined,
): Promise<void> {
  const receiver = (track as { receiver?: RTCRtpReceiver } | undefined)?.receiver;
  if (!receiver) return;
  const lines: ReceiveStatsLine[] = [];
  try {
    (await receiver.getStats()).forEach((line: ReceiveStatsLine) => {
      if (line.type === 'inbound-rtp' && line.kind === 'video') lines.push(line);
    });
  } catch {
    return;
  }
  const [line] = lines;
  if (!line) return;
  const sample: ReceiveSample = {
    t: line.timestamp ?? performance.now(),
    bytes: line.bytesReceived ?? 0,
    frames: line.framesDecoded ?? 0,
    width: line.frameWidth ?? 0,
    height: line.frameHeight ?? 0,
  };
  const measurement = witness.record(userId, sample);
  if (measurement && witness.shouldReport(userId, measurement)) {
    void report(witness, userId, measurement);
  }
}

async function report(
  witness: QualityWitness,
  userId: string,
  measurement: VideoMeasurement,
): Promise<void> {
  const { channelId } = useVoice.getState();
  const { source } = witness.rules;
  const key = `${source}:${userId}`;
  if (channelId === null || reporting.has(key)) return;
  reporting.add(key);
  try {
    const { quality: allowed } = await api.post<QualityReportResponse>(
      `/api/v1/channels/${channelId}/voice/stream-reports`,
      { userId, source, measurement },
    );
    witness.allow(userId, allowed);
  } catch (error) {
    // They no longer share or don't have the camera (or I'm no longer in the channel): nothing
    // to measure. The rest (the reports limit, the network) is retried with the next window.
    if (
      error instanceof ApiRequestError &&
      (error.code === ErrorCode.SCREEN_SHARE_NOT_ACTIVE ||
        error.code === ErrorCode.CAMERA_NOT_ACTIVE ||
        error.code === ErrorCode.NOT_IN_VOICE)
    ) {
      witness.forget(userId);
    }
  } finally {
    reporting.delete(key);
  }
}

/**
 * The server warns me that my screen or my camera goes above my plan, or withdraws it. The
 * warning is told in the voice bar, in amber; the withdrawal, in red, replaces it and stops
 * sharing (or turns off the camera) here: LiveKit has already removed my permission and
 * unpublished the track; this releases the capture.
 */
function setWarning(source: WarningSource, text: string | null): void {
  useVoice.setState((state) => ({ warnings: withWarning(state.warnings, source, text) }));
}

function onScreenNotice(notice: ScreenNotice): void {
  const { channelId } = useVoice.getState();
  const data = notice.data;
  if (channelId !== data.channelId) return;
  const quality = translate('quality.name', {
    ns: 'voice',
    height: data.allowed.height,
    fps: data.allowed.fps,
  });
  if (notice.source === 'camera') {
    if (notice.kind === 'warning') {
      setWarning('camera', translate('notices.cameraAbovePlan', { ns: 'voice', quality }));
      return;
    }
    cameraRevokedUntil = Date.parse(notice.data.until);
    if (useVoice.getState().cameraOn) void turnCameraOff();
    setWarning('camera', null);
    useVoice.setState({
      error: translate('notices.cameraStopped', {
        ns: 'voice',
        quality,
        time: formatter().time(notice.data.until),
      }),
    });
    return;
  }
  if (notice.kind === 'warning') {
    setWarning('screen', translate('notices.screenAbovePlan', { ns: 'voice', quality }));
    return;
  }
  if (useVoice.getState().sharing) void stopScreenShare();
  setWarning('screen', null);
  useVoice.setState({
    error: translate('notices.screenStopped', { ns: 'voice', quality }),
  });
}
gateway.subscribeScreenNotices(onScreenNotice);
function releaseRoom(): void {
  const old = room;
  room = null;
  stopMeasuring();
  forgetRoom();
  appliedFilter = null;
  screenTracks.clear();
  cameraTracks.clear();
  useVoice.setState((state) => ({
    filter: null,
    sharing: false,
    watching: null,
    cameraOn: false,
    camerasVersion: state.camerasVersion + 1,
    peersWithoutKey: NOBODY,
  }));
  for (const { speaker } of speakers.values()) speaker.release();
  speakers.clear();
  const disconnected = old?.disconnect();
  // Stops exchanging keys now; its worker, once the room no longer uses it.
  roomE2ee?.release(disconnected);
  roomE2ee = null;
  stopWatchingStream();
  useVoice.setState({ stream: null });
  // Outside voice, RNNoise's audio thread has nothing to do.
  if (rnnoiseAudioContext?.state === 'running') {
    void rnnoiseAudioContext.suspend().catch(() => undefined);
  }
}

function messageOf(error: unknown): string {
  if (error instanceof ApiRequestError) {
    // The API sends the specific reason in `details` (e.g. the screens limit), but in English:
    // it's said with our own text according to the field. If not, the code's, which already
    // arrives translated.
    const details = (error.details ?? {}) as Record<string, unknown>;
    if (typeof details['streams'] === 'string') {
      // How many screens fit is the server's (docs/06), as the API computes it.
      const { guildId, tier } = useVoice.getState();
      const server = useGatewayStore.getState().servers.find((s) => s.id === guildId);
      const max = getEntitlements(server ?? { tier }).maxSimultaneousStreams;
      return translate('notices.screenLimit', { ns: 'voice', count: max });
    }
    if (typeof details['channel'] === 'string') {
      return translate('notices.cannotJoinThatChannel', { ns: 'voice' });
    }
    return error.message;
  }
  // Calls are end-to-end encrypted, and this browser can't (docs/05).
  if (error instanceof Error && error.name === 'E2eeUnsupportedError') {
    return translate('notices.browserWithoutEncryption', { ns: 'voice' });
  }
  return translate('notices.connectFailed', { ns: 'voice' });
}

/** Whether an error is that this tab is from before and has to reload (docs/05). */
function mustReload(error: unknown): boolean {
  return error instanceof ApiRequestError && error.code === ErrorCode.CLIENT_OUTDATED;
}

// --- Joining fast: prewarming and measuring (docs/05, joining voice) ---

/** The ongoing join and the last one that got to connect, with their timings. */
let ongoingJoin: Stopwatch | null = null;
let lastJoin: { readonly steps: readonly Step[]; readonly url: string } | null = null;

/**
 * How long each step of the last voice join took, in ms since it was pressed: for the debug
 * data of the "Voice connection" panel (in English).
 */
export function joinTimings(): Record<string, { startMs: number; endMs: number }> | null {
  return lastJoin ? stepTimings(lastJoin.steps) : null;
}

/**
 * Publishes the already opened microphone in the just connected room, as soon as both are
 * there: without waiting for RNNoise, which is put on top afterwards (`adjustFilter`, with the
 * track already published) as soon as it loads. With push to talk and the key released, it's
 * published muted: on pressing it's only reactivated, which is instant. If something fails,
 * it's released and `adjustMicrophone` tries as always.
 */
async function publishMicrophone(
  current: Room,
  track: LocalAudioTrack,
  { Track, timings }: { Track: typeof LiveKitTrack; timings: Stopwatch },
): Promise<void> {
  const from = timings.now();
  // A moderator muted me while connecting: nothing is published.
  if (!microphoneCanOpen()) {
    track.stop();
    return;
  }
  try {
    if (pushToTalk() && !useVoice.getState().pttPressed) await track.mute();
    // `publishTrack`'s type and the track's don't match with `exactOptionalPropertyTypes`
    // (livekit-client's optional `processor`); it's the same class.
    await current.localParticipant.publishTrack(
      track as unknown as Parameters<Room['localParticipant']['publishTrack']>[0],
      { source: Track.Source.Microphone },
    );
    timings.record('published', from);
  } catch (error) {
    console.warn('Could not publish the microphone opened in advance.', error);
    track.stop();
  }
}

/** The voice server's http(s) URL, to prewarm; empty if unknown. */
function prewarmUrl(): string {
  if (!LIVEKIT_URL) return '';
  try {
    const url = new URL(LIVEKIT_URL);
    url.protocol =
      url.protocol === 'wss:' ? 'https:' : url.protocol === 'ws:' ? 'http:' : url.protocol;
    return url.toString();
  } catch {
    return '';
  }
}

let lastPrewarm = 0;
/** How often, at most, it prewarms again: Chrome keeps what's resolved for a while. */
const PREWARM_INTERVAL_MS = 60_000;

/**
 * Prewarms the connection with the voice server: resolves the DNS and opens the TLS (the
 * session stays cached and the signal resumes it), like livekit-client's
 * `Room.prepareConnection`, which makes exactly this `HEAD` request. Cheap: without a body,
 * once a minute at most. It's called on entering a server with voice channels.
 */
export function prewarmConnection(): void {
  const url = prewarmUrl();
  if (!url || useVoice.getState().connection !== 'out') return;
  const now = Date.now();
  if (now - lastPrewarm < PREWARM_INTERVAL_MS) return;
  lastPrewarm = now;
  // `no-cors`: the response doesn't need to be read, only the way opened.
  void fetch(url, {
    method: 'HEAD',
    mode: 'no-cors',
    cache: 'no-store',
    credentials: 'omit',
  }).catch(() => undefined);
}

let sdkPreloaded = false;

/**
 * What `prewarmConnection` does and, on top, downloads what will be needed on joining:
 * `livekit-client` and RNNoise's wasm (if suppression is on). It's called on hovering a voice
 * channel or the call button: it's almost sure it's going to be joined.
 */
export function prewarmVoice(): void {
  prewarmConnection();
  if (sdkPreloaded || useVoice.getState().connection !== 'out') return;
  sdkPreloaded = true;
  // With the encryption's key exchange, which is also needed to connect.
  void Promise.all([import('livekit-client'), import('./room-e2ee.js')]).catch(() => {
    sdkPreloaded = false;
  });
  preloadRnnoise();
}

let rnnoisePreloaded = false;

/**
 * Downloads RNNoise's module and wasm (~115 KB gz, in the browser cache) if suppression is on.
 * At app startup it goes in `requestIdleCallback`, when the browser has nothing else to do:
 * that way on joining voice it's already there.
 */
function preloadRnnoise(whenIdle = false): void {
  if (rnnoisePreloaded || wantedFilter() !== 'rnnoise') return;
  rnnoisePreloaded = true;
  const load = (): void => {
    void import('./noise.js')
      .then((m) => m.preloadRnnoise())
      .catch(() => {
        rnnoisePreloaded = false;
      });
  };
  if (!whenIdle) load();
  else if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(load, { timeout: 15_000 });
  } else setTimeout(load, 5_000);
}

// With the session ready (and its settings, which say whether suppression is on).
gateway.subscribeReady(() => {
  preloadRnnoise(true);
});

/**
 * Joins a voice channel (or switches to it).
 *
 * The notice to the gateway and the token request go out at the same time: the gateway
 * records the join and the API waits to see it before giving the token. Chaining them would
 * be one more network round trip every time someone joins.
 */
export async function joinVoice(guildId: string, channelId: string, tier: number): Promise<void> {
  const current = useVoice.getState();
  if (current.channelId === channelId && current.connection !== 'out') return;

  const mine = ++attempt;
  cancelLeaveWait();
  // With the gesture of joining, the browser lets the output context start: if someone is
  // kept above 100 %, it will sound that way from the start.
  if (anyAboveNormal()) outputContext();
  void checkOutput();
  releaseRoom();
  useVoice.setState({
    connection: 'connecting',
    guildId,
    channelId,
    tier,
    error: null,
    warnings: NO_WARNINGS,
    needsReload: false,
    speaking: NOBODY,
    noMicrophone: false,
  });
  notifyGateway();
  const timings = stopwatch();
  ongoingJoin = timings;

  try {
    // At once: the token, the SDK, the encryption, the microphone and RNNoise (docs/05,
    // joining voice). Before, the microphone and the filter waited for the room to connect.
    // To connect only the token, the SDK and the encryption (which takes less than the token)
    // are awaited.
    const withFilter = wantedFilter() === 'rnnoise';
    const me = useGatewayStore.getState().user?.id ?? '';
    const tokenRequest: RequestVoiceToken = { e2ee: true };
    const prepared = await prepareJoin(
      {
        token: () => api.post<VoiceToken>(`/api/v1/channels/${channelId}/voice`, tokenRequest),
        sdk: () => import('livekit-client'),
        // Every call is end-to-end encrypted (docs/05): the worker, the ECDH pair and my
        // sender key, before connecting.
        e2ee: async () => (await import('./room-e2ee.js')).prepareE2ee(me),
        // Muted or deafened it isn't opened: neither permission is asked nor the microphone
        // light turned on until needed (as before).
        microphone:
          microphoneCanOpen() && !useVoice.getState().noMicrophone
            ? async (sdk) => (await sdk).createLocalAudioTrack(audioCaptureOptions())
            : null,
        filter: withFilter ? prepareRnnoiseModule : null,
        releaseMicrophone: (track) => {
          track.stop();
        },
        releaseE2ee: (e2ee) => {
          e2ee.discard();
        },
      },
      timings,
    );
    const microphone = prepared.microphone;
    /** If in the end it isn't used, the microphone is released as soon as it opens. */
    const releaseMicrophone = (): void => {
      void microphone?.then((r) => {
        if (r.ok) r.value.stop();
      });
    };
    if (mine !== attempt) {
      releaseMicrophone();
      prepared.e2ee.discard();
      return;
    }
    const credentials = prepared.token;
    // What the token says rules: if it doesn't carry the camera because of a withdrawal, until when.
    cameraRevokedUntil =
      credentials.cameraSuspendedUntil === undefined
        ? null
        : Date.parse(credentials.cameraSuspendedUntil);
    const livekit = prepared.sdk;
    const e2ee = prepared.e2ee;
    void prepared.filter?.then((r) => {
      if (!r.ok) console.warn('Noise suppression: RNNoise could not load.', r.error);
    });

    const { DisconnectReason, Room, RoomEvent, Track } = livekit;
    const settings = useGatewayStore.getState().settings;
    const created = new Room({
      adaptiveStream: true,
      dynacast: true,
      audioCaptureDefaults: audioCaptureOptions(),
      ...(settings?.outputDeviceId ? { audioOutput: { deviceId: settings.outputDeviceId } } : {}),
      publishDefaults: {
        dtx: true,
        // With end-to-end encryption, livekit-client doesn't send RED (`disableRed` when
        // publishing): each encrypted frame goes once. See docs/05.
        red: true,
        // The best between the server's tier and my plan (docs/06): a Pro goes at 256 kbps
        // also in a server without tier and in a DM or a group. Until 0.0.17 only the tier
        // counted, and the plan didn't raise the voice anywhere.
        audioPreset: {
          maxBitrate: getEntitlements(
            { tier },
            useSubscription.getState().subscription?.plan ?? 'free',
          ).maxVoiceBitrate,
        },
      },
      // `e2ee` and not `encryption`: with `encryption`, livekit-client also encrypts the data
      // messages with the frames' keys, and the ones that share those keys couldn't be read
      // before having them. Ours are already encrypted for each one.
      e2ee: e2ee.options,
    });
    // Encrypt what it publishes from the start: without tracks yet, it republishes nothing.
    await created.setE2EEEnabled(true);
    if (mine !== attempt) {
      releaseMicrophone();
      e2ee.discard();
      return;
    }
    roomE2ee = e2ee.attach(created, {
      onChange: (withoutKey) => {
        if (room === created) useVoice.setState({ peersWithoutKey: withoutKey });
      },
    });

    created
      .on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
        if (track.kind === Track.Kind.Video && isCamera(publication.source)) {
          cameraTracks.set(participant.identity, track);
          useVoice.setState((state) => ({ camerasVersion: state.camerasVersion + 1 }));
          return;
        }
        if (track.kind === Track.Kind.Video) {
          // Someone's screen: the viewer hooks it to its <video>.
          screenTracks.set(participant.identity, track);
          useVoice.setState((state) => ({ screensVersion: state.screensVersion + 1 }));
          return;
        }
        const audio = track.attach();
        document.body.appendChild(audio);
        const theirs: TrackSpeaker = {
          speaker: new Speaker(audio, track as RemoteAudioTrack),
          userId: participant.identity,
          screen: (publication.source as string) === 'screen_share_audio',
        };
        speakers.set(track.sid ?? participant.identity, theirs);
        applyToSpeaker(theirs);
      })
      .on(RoomEvent.TrackUnsubscribed, (track, publication, participant) => {
        if (track.kind === Track.Kind.Video && isCamera(publication.source)) {
          if (cameraTracks.get(participant.identity) === track) {
            cameraTracks.delete(participant.identity);
          }
          useVoice.setState((state) => ({ camerasVersion: state.camerasVersion + 1 }));
          return;
        }
        if (track.kind === Track.Kind.Video) {
          if (screenTracks.get(participant.identity) === track) {
            screenTracks.delete(participant.identity);
          }
          useVoice.setState((state) => ({ screensVersion: state.screensVersion + 1 }));
          return;
        }
        const key = track.sid ?? participant.identity;
        track.detach().forEach((element) => {
          element.remove();
        });
        // With its Web Audio chain, if it was above 100 %. Deafening goes through here:
        // everyone's audio stops being received.
        speakers.get(key)?.speaker.release();
        speakers.delete(key);
      })
      // Turning the camera off mutes it, it doesn't unpublish it (that way turning it on is
      // instant): the tiles have to find out anyway.
      .on(RoomEvent.TrackMuted, (publication) => {
        if (isCamera(publication.source)) {
          useVoice.setState((state) => ({ camerasVersion: state.camerasVersion + 1 }));
        }
      })
      .on(RoomEvent.TrackUnmuted, (publication) => {
        if (isCamera(publication.source)) {
          useVoice.setState((state) => ({ camerasVersion: state.camerasVersion + 1 }));
        }
      })
      // A moderator takes my microphone (or hearing) away or gives it back: it's adjusted
      // again with the permissions already changed in the room.
      .on(RoomEvent.ParticipantPermissionsChanged, (_before, participant) => {
        if (participant !== created.localParticipant) return;
        adjustSubscriptions();
        void adjustMicrophone();
      })
      // Nothing subscribes by itself (`autoSubscribe: false`): each new track goes through here.
      .on(RoomEvent.TrackPublished, (publication) => {
        adjustSubscriptions();
        if (isScreenShare(publication.source)) {
          playScreenSound({ starts: true, mine: false, ofRoom: created, stillInRoom: true });
        }
      })
      .on(RoomEvent.TrackUnpublished, (publication, participant) => {
        if (isCamera(publication.source)) cameraWitness.forget(participant.identity);
        if (isScreenShare(publication.source)) {
          screenWitness.forget(participant.identity);
          // Whoever leaves the room is no longer in it when their tracks are withdrawn.
          playScreenSound({
            starts: false,
            mine: false,
            ofRoom: created,
            stillInRoom: created.remoteParticipants.has(participant.identity),
          });
        }
        // If the person I was watching stops sharing, the viewer closes. With a moment of
        // grace: if their screen comes back right away (it switched codec live, docs/05), it
        // keeps being watched without touching anything.
        if (useVoice.getState().watching === participant.identity) {
          setTimeout(() => {
            if (useVoice.getState().watching !== participant.identity) return;
            const continues = [...participant.trackPublications.values()].some((p) =>
              isScreenShare(p.source),
            );
            if (!continues) useVoice.setState({ watching: null });
          }, CODEC_SWITCH_GRACE_MS);
        }
      })
      .on(RoomEvent.LocalTrackPublished, (publication) => {
        if (isCamera(publication.source)) {
          useVoice.setState((state) => ({
            cameraOn: true,
            camerasVersion: state.camerasVersion + 1,
          }));
        }
        if (isScreenShare(publication.source)) {
          useVoice.setState((state) => ({
            sharing: true,
            screensVersion: state.screensVersion + 1,
          }));
          // When it really goes out, not when opening the picker: if it's cancelled, nothing
          // happened. Nor when republishing it in another codec: it was already being shared.
          if (!switchingCodec) {
            playScreenSound({ starts: true, mine: true, ofRoom: created, stillInRoom: true });
          }
        }
      })
      .on(RoomEvent.LocalTrackUnpublished, (publication) => {
        if (isCamera(publication.source)) {
          useVoice.setState((state) => ({
            cameraOn: false,
            camerasVersion: state.camerasVersion + 1,
          }));
        }
        // Also when it's stopped from the browser's bar ("Stop sharing").
        if (isScreenShare(publication.source) && useVoice.getState().sharing && !switchingCodec) {
          void stopScreenShare();
        }
      })
      .on(RoomEvent.AudioPlaybackStatusChanged, () => {
        useVoice.setState({ audioBlocked: !created.canPlaybackAudio });
      })
      .on(RoomEvent.Reconnecting, () => {
        useVoice.setState({ connection: 'reconnecting' });
      })
      .on(RoomEvent.Reconnected, () => {
        useVoice.setState({ connection: 'connected' });
      })
      .on(RoomEvent.Disconnected, (reason) => {
        // If the room dropping is the current one (not one we released when switching), it leaves.
        if (room !== created) return;
        // The server took me out: a moderator moved me (my state is already in another
        // channel, or arrives in a moment through the gateway) or disconnected me. It waits a
        // moment to know which before taking the call as over.
        // The key exchange is released on its own with the room (room-e2ee.ts).
        roomE2ee = null;
        if (reason === DisconnectReason.PARTICIPANT_REMOVED) {
          room = null;
          stopMeasuring();
          useVoice.setState({ peersWithoutKey: NOBODY });
          afterRemovedFromChannel();
          return;
        }
        // On closing or reloading, livekit-client disconnects by itself: it isn't a drop, and
        // the room is remembered to join again on loading.
        if (reason !== DisconnectReason.CLIENT_INITIATED) {
          forgetRoom();
          playSound('leave');
        }
        stopMeasuring();
        room = null;
        useVoice.setState({
          connection: 'out',
          guildId: null,
          channelId: null,
          speaking: NOBODY,
          peersWithoutKey: NOBODY,
          error: translate('notices.connectionLost', { ns: 'voice' }),
        });
      });

    room = created;
    roomUrl = credentials.url;
    const connecting = timings.now();
    created.once(RoomEvent.SignalConnected, () => {
      timings.record('signal', connecting);
    });
    try {
      await created.connect(credentials.url, credentials.token, { autoSubscribe: false });
    } catch (error) {
      releaseMicrophone();
      throw error;
    }
    // What comes after the signal: ICE and DTLS until media flows.
    const signal = timings.steps().find((p) => p.step === 'signal');
    timings.record('media', signal?.end ?? connecting);
    if (mine !== attempt) {
      releaseMicrophone();
      void created.disconnect();
      return;
    }

    // "Voice connected" as soon as there's a connection; the microphone is published right after.
    timings.record('connected', 0);
    useVoice.setState({ connection: 'connected' });
    adjustSubscriptions();
    startMeasuring();
    rememberRoom({ guildId, channelId, tier });
    useVoice.setState({ audioBlocked: !created.canPlaybackAudio });

    // The microphone, as soon as it's open (almost always it already is).
    const opened = microphone ? await microphone : null;
    if (mine !== attempt) {
      if (opened?.ok) opened.value.stop();
      return;
    }
    if (opened?.ok === false) {
      // Without permission or without a device: inside, to listen.
      console.warn('Could not open the microphone.', opened.error);
      useVoice.setState({
        noMicrophone: true,
        error: translate('notices.listenOnly', { ns: 'voice' }),
      });
    } else if (opened?.ok) {
      await publishMicrophone(created, opened.value, { Track, timings });
      if (mine !== attempt) return;
    }
    // The join sound, when you already hear and are heard: not before audio flows.
    playSound('join');
    // Opens or mutes as it applies and puts RNNoise on top of the already published track.
    await adjustMicrophone();
    if (ongoingJoin === timings) lastJoin = { steps: timings.steps(), url: credentials.url };
  } catch (error) {
    if (mine !== attempt) return;
    releaseRoom();
    useVoice.setState({
      connection: 'out',
      guildId: null,
      channelId: null,
      error: messageOf(error),
      needsReload: mustReload(error),
    });
    // The gateway may have recorded it even if the rest failed afterwards: it can't stay inside.
    gateway.updateVoiceState({ guildId, channelId: null, selfMute: false, selfDeaf: false });
  }
}

export function leaveVoice(): void {
  cancelLeaveWait();
  const { guildId } = useVoice.getState();
  if (useVoice.getState().connection === 'connected') playSound('leave');
  attempt++;
  releaseRoom();
  useVoice.setState({
    connection: 'out',
    guildId: null,
    channelId: null,
    speaking: NOBODY,
    error: null,
    warnings: NO_WARNINGS,
  });
  if (guildId !== null) {
    gateway.updateVoiceState({ guildId, channelId: null, selfMute: false, selfDeaf: false });
  }
}

export function toggleMute(): void {
  const { muted, deafened } = useVoice.getState();
  // Unmuting while deafened is wanting to come back completely.
  const next = deafened ? false : !muted;
  useVoice.setState({ muted: next, deafened: false });
  // Undeafening through here sounds like undeafening.
  playSound(deafened ? 'undeafen' : next ? 'mute' : 'unmute');
  writeBool('klang:voice:muted', next);
  writeBool('klang:voice:deafened', false);
  adjustSubscriptions();
  void adjustMicrophone();
  notifyGateway();
}

export function toggleDeafen(): void {
  const deafened = !useVoice.getState().deafened;
  useVoice.setState({ deafened });
  playSound(deafened ? 'deafen' : 'undeafen');
  writeBool('klang:voice:deafened', deafened);
  adjustSubscriptions();
  void adjustMicrophone();
  notifyGateway();
}

export function clearVoiceError(): void {
  useVoice.setState({ error: null, needsReload: false });
}

export function clearVoiceWarning(source: WarningSource): void {
  setWarning(source, null);
}

// --- What arrives from the gateway ---

/**
 * If the gateway takes me out (another tab has joined, I've been moved or I've been left
 * without a session), I release LiveKit. Not while connecting: when switching channel my own
 * leaving of the old one arrives first, and it isn't a kick.
 */
gateway.subscribeVoice((event: VoiceStateEvent, previous) => {
  const me = useGatewayStore.getState().user?.id;
  const { connection, channelId } = useVoice.getState();
  if (event.userId !== me || connection === 'out' || connection === 'connecting') return;

  const fromAnotherSession = event.channelId !== null && event.sessionId !== gateway.session;
  if (fromAnotherSession) {
    playSound('leave');
    attempt++;
    releaseRoom();
    useVoice.setState({
      connection: 'out',
      guildId: null,
      channelId: null,
      speaking: NOBODY,
      error: translate('notices.fromAnotherWindow', { ns: 'voice' }),
    });
    return;
  }
  if (event.channelId === null) {
    // Leaving a channel I'm no longer in (I switched myself) says nothing.
    if (previous !== undefined && previous.channelId !== channelId) return;
    // I've been taken out of my channel: it may be a move (their join arrives right behind)
    // or a disconnection. The common wait decides.
    afterRemovedFromChannel();
    return;
  }

  // A moderator has moved me: to the new channel's room.
  if (event.channelId !== channelId) {
    void joinVoice(event.guildId, event.channelId, useVoice.getState().tier);
    return;
  }

  // A moderator has muted or deafened me (or undone it).
  if (previous?.mute !== event.mute || previous.deaf !== event.deaf) {
    adjustSubscriptions();
    void adjustMicrophone();
  }
});

/** A new gateway session: if it was in voice, it signs up again with it. */
gateway.subscribeReady(() => {
  if (useVoice.getState().connection !== 'out') notifyGateway();
});

// --- Push to talk ---

/** Typing in a field, the key is for typing; unless it isn't a character. */
function typingInField(event: KeyboardEvent): boolean {
  const target = event.target as HTMLElement | null;
  const editable =
    target?.isContentEditable === true ||
    target?.tagName === 'INPUT' ||
    target?.tagName === 'TEXTAREA';
  return editable && event.key.length === 1;
}

function isPushToTalkKey(event: KeyboardEvent): boolean {
  const settings = useGatewayStore.getState().settings;
  return Boolean(settings?.pttEnabled && settings.pttKeybind === event.code);
}

/**
 * The mouse button to talk, as `MouseEvent.button` (1 middle, 3 and 4 side), or null: push to
 * talk off or with a keyboard key.
 */
function pushToTalkButton(): number | null {
  const settings = useGatewayStore.getState().settings;
  return settings?.pttEnabled ? browserButtonFromKeybind(settings.pttKeybind) : null;
}

/**
 * Whether it sounded on press: the release one only sounds then (voice-sounds.ts). The sounds
 * go out through the speakers, not the microphone: you hear them and nobody else.
 */
let soundedOnPress = false;

function releaseKey(): void {
  if (!useVoice.getState().pttPressed) return;
  useVoice.setState({ pttPressed: false });
  void adjustMicrophone();
  const sound = soundForPushToTalk({ pressed: false, audible: false, soundedOnPress });
  soundedOnPress = false;
  // If the call was left with the key pressed, `salir` already sounded: nothing else.
  if (sound && useVoice.getState().connection === 'connected') playSound(sound);
}

function pressKey(): void {
  if (useVoice.getState().pttPressed || useVoice.getState().connection !== 'connected') return;
  useVoice.setState({ pttPressed: true });
  void adjustMicrophone();
  const sound = soundForPushToTalk({
    pressed: true,
    audible: microphoneCanOpen(),
    soundedOnPress: false,
  });
  soundedOnPress = sound !== null;
  if (sound) playSound(sound);
}

// With a mouse button assigned, that button stops doing its own thing on the page: "back" and
// "forward" don't navigate, and the middle one neither opens links in another tab nor scrolls.
// In the capture phase, before anyone; on desktop too, even if the system hears the key.
for (const type of ['mousedown', 'mouseup', 'auxclick'] as const) {
  window.addEventListener(
    type,
    (event) => {
      if (event.button === pushToTalkButton()) event.preventDefault();
    },
    { capture: true },
  );
}

const desktop = platform.desktop();
if (desktop && platform.hasGlobalPushToTalk()) {
  // On desktop the system hears the key (docs/05): also with the window behind or minimized.
  // Then it isn't listened to here, which would count it twice.
  desktop.onPushToTalk((pressed) => {
    if (pressed) pressKey();
    else releaseKey();
  });
  // Which key to listen to: only with push to talk on and inside a call. Outside that there's
  // no need to listen to anyone's keyboard.
  let listened: string | null = null;
  const sync = (): void => {
    const settings = useGatewayStore.getState().settings;
    const inside = useVoice.getState().connection === 'connected';
    const key = inside && settings?.pttEnabled ? (settings.pttKeybind ?? null) : null;
    if (key === listened) return;
    listened = key;
    desktop.setPushToTalkKey(key);
  };
  useVoice.subscribe(sync);
  useGatewayStore.subscribe(sync);
} else {
  window.addEventListener('keydown', (event) => {
    if (event.repeat || !isPushToTalkKey(event) || typingInField(event)) return;
    pressKey();
  });
  window.addEventListener('keyup', (event) => {
    if (isPushToTalkKey(event)) releaseKey();
  });
  // A mouse button: only with the pointer on the page, like the keyboard with the focus.
  window.addEventListener('mousedown', (event) => {
    if (event.button === pushToTalkButton()) pressKey();
  });
  window.addEventListener('mouseup', (event) => {
    if (event.button === pushToTalkButton()) releaseKey();
  });
  // If the window loses focus with the key pressed, the keyup never arrives.
  window.addEventListener('blur', releaseKey);
}

// --- Reloading the page ---

/**
 * The channel this tab was in, to join again on reload. In `sessionStorage`, which is the
 * tab's: another open tab doesn't take the call.
 */
const ROOM_KEY = 'klang:voice:room';

function rememberRoom(remembered: { guildId: string; channelId: string; tier: number }): void {
  try {
    sessionStorage.setItem(ROOM_KEY, JSON.stringify(remembered));
  } catch {
    // Without storage, on reload it doesn't join again. Nothing else.
  }
}

function forgetRoom(): void {
  try {
    sessionStorage.removeItem(ROOM_KEY);
  } catch {
    // Same as above.
  }
}

function rememberedRoom(): { guildId: string; channelId: string; tier: number } | null {
  try {
    const stored = readItem(sessionStorage, ROOM_KEY);
    return stored === null
      ? null
      : (JSON.parse(stored) as { guildId: string; channelId: string; tier: number });
  } catch {
    return null;
  }
}

/** On reload, back to the same channel. */
function rejoinIfNeeded(): void {
  if (useVoice.getState().connection !== 'out') return;
  const remembered = rememberedRoom();
  if (remembered) void joinVoice(remembered.guildId, remembered.channelId, remembered.tier);
}

gateway.subscribeReady(rejoinIfNeeded);
// This module goes with the server route, which loads on demand: on reload, the READY may have
// arrived before it. If the gateway is already ready, it rejoins now.
if (useGatewayStore.getState().status === 'ready') rejoinIfNeeded();

/**
 * On closing or reloading, it leaves the list at once: otherwise, the rest saw this person
 * inside, without audio, during the gateway's reconnection margin. If it's a reload, it joins
 * again by itself right after loading.
 */
window.addEventListener('pagehide', () => {
  const { guildId, connection } = useVoice.getState();
  if (guildId !== null && connection !== 'out') {
    gateway.updateVoiceState({ guildId, channelId: null, selfMute: false, selfDeaf: false });
  }
});

/** After reloading, the browser doesn't let anything sound until a click: this unlocks it. */
export function unlockAudio(): void {
  // The context of the voices above 100 %, with the same click (audio-output.ts).
  if (anyAboveNormal()) outputContext();
  void room?.startAudio().then(() => {
    useVoice.setState({ audioBlocked: false });
    // `startAudio` removes the `muted` from every `<audio>`: whoever sounds through Web Audio
    // gets theirs silenced again.
    applyAllVolumes();
  });
}

// --- Screen sharing ---

/** The maximum the API allowed the last time sharing started. */
let maxScreenQuality: VideoQuality | null = null;

/**
 * What's needed to follow my screen's stream and change its mode by itself (docs/05,
 * screen share codec and mode): the codec, the quality, the mode with its count of
 * readings and the previous reading, to get the bitrate.
 */
let currentStream: {
  codec: ScreenShareCodec;
  hardware: boolean;
  /**
   * Whether it's end-to-end encrypted (all of them, since 0.0.16): then it always goes in
   * H.264 and the codec isn't switched even if it ends up in software (there's no other that
   * everyone decodes; see `chooseCodec`).
   */
  encrypted: boolean;
  /** The chosen one, trimmed to the plan. */
  quality: VideoQuality;
  /**
   * The one it's encoded with: the chosen one, without going beyond what's captured
   * (`qualityForCapture`). The high layer's bitrate cap comes from it.
   */
  encoded: VideoQuality;
  mode: ModeState;
  previous: { readonly bytes: number; readonly t: number } | null;
  /** Consecutive readings in which the encoder turned out to be a software one. */
  softwareReadings: number;
  /** What the computer can encode, to move to the next codec if this one fails. */
  capabilities: EncodingCapabilities;
  /** The H.264 profiles offered (those of the best hardware profile). */
  h264Profiles: readonly string[];
} | null = null;

/**
 * Whether the codec is being switched live (one that ended up in software → the next): the
 * screen is withdrawn and published again, and that isn't stopping sharing.
 */
let switchingCodec = false;

/** Where it's recorded that a codec ends up in software in this browser (with its version). */
const softwareKey = (codec: ScreenShareCodec): string => `klang:screen:${codec}-software`;

/**
 * The codecs already seen in this browser to end up in software (OpenH264, libaom) even though
 * `encodingInfo` says they run on hardware. It's stored with the browser and its version: on
 * updating, it's tried again.
 */
function codecsEndingInSoftware(): Set<ScreenShareCodec> {
  const discarded = new Set<ScreenShareCodec>();
  try {
    for (const codec of ['av1', 'h264'] as const) {
      if (readItem(localStorage, softwareKey(codec)) === navigator.userAgent) {
        discarded.add(codec);
      }
    }
  } catch {
    // Without storage, it's tried again. Nothing else.
  }
  return discarded;
}
let streamTimer: ReturnType<typeof setInterval> | null = null;

function stopWatchingStream(): void {
  if (streamTimer) clearInterval(streamTimer);
  streamTimer = null;
  currentStream = null;
}

/** My published screen track, if there is one. */
function myScreenTrack() {
  return [...(room?.localParticipant.trackPublications.values() ?? [])].find(
    (p) => (p.source as string) === 'screen_share',
  )?.track;
}

/**
 * Sets the mode in the encoder: only the preference when degrading. The `contentHint` is set
 * when publishing and isn't touched: changing it rebuilds the encoder (see `modeSettings`).
 */
async function applyMode(mode: ScreenMode): Promise<void> {
  const track = myScreenTrack();
  if (!track || !currentStream) return;
  const settings = modeSettings(mode, currentStream.codec);
  // Also to the backup codec's, if there is one: with AV1, the H.264 LiveKit asks for for
  // whoever doesn't decode AV1 goes in a single layer and the same would happen to it (see
  // `modeSettings`).
  const backups =
    'simulcastCodecs' in track
      ? [...(track as LocalVideoTrack).simulcastCodecs.values()].map((c) => c.sender)
      : [];
  for (const sender of [track.sender, ...backups]) {
    if (sender) await setDegradationPreference(sender, settings);
  }
}

/** A sender's preference when degrading, live. */
async function setDegradationPreference(
  sender: RTCRtpSender,
  settings: ModeSettings,
): Promise<void> {
  const parameters = sender.getParameters();
  // `maintain-framerate-and-resolution` isn't in the DOM types yet.
  (parameters as { degradationPreference?: string }).degradationPreference =
    settings.degradationPreference;
  await sender.setParameters(parameters).catch((error: unknown) => {
    console.warn('Could not change the screen mode.', error);
  });
}

interface SendStatsLine {
  type?: string;
  kind?: string;
  bytesSent?: number;
  timestamp?: number;
  targetBitrate?: number;
  framesPerSecond?: number;
  /** In `media-source`: the size of what the capture gives. */
  width?: number;
  height?: number;
  encoderImplementation?: string;
  powerEfficientEncoder?: boolean;
  active?: boolean;
}

/**
 * A reading of the stream (every `STREAM_READ_INTERVAL_MS`, only while sharing): the fps the
 * capture gives, the bitrate going out and the encoder's cap. With that `nextMode`
 * decides, and if it changes, it's applied.
 */
async function watchStream(): Promise<void> {
  const track = myScreenTrack();
  const stream = currentStream;
  if (!track?.sender || !stream) return;
  const lines: SendStatsLine[] = [];
  try {
    (await track.sender.getStats()).forEach((line: SendStatsLine) => {
      lines.push(line);
    });
  } catch {
    return;
  }
  let bytes = 0;
  let t: number | null = null;
  let target: number | null = null;
  let sourceFps: number | null = null;
  let sourceSize: { width?: number | undefined; height?: number | undefined } = {};
  /** The layer sending the most (the big one), to know which encoder is used. */
  let chosen: SendStatsLine | null = null;
  let active = 0;
  for (const line of lines) {
    if (line.type === 'outbound-rtp' && line.kind === 'video' && line.active !== false) {
      active++;
      bytes += line.bytesSent ?? 0;
      t = line.timestamp ?? t;
      // With simulcast, the cap is the sum of the layers.
      if (line.targetBitrate !== undefined) target = (target ?? 0) + line.targetBitrate;
      if ((line.bytesSent ?? 0) > (chosen?.bytesSent ?? -1)) chosen = line;
    }
    if (line.type === 'media-source' && line.kind === 'video') {
      sourceFps = line.framesPerSecond ?? null;
      sourceSize = { width: line.width, height: line.height };
    }
  }
  if (currentStream !== stream) return;

  // If what's captured has changed size (another window, or it's been resized), the high
  // layer's cap goes with it: never 1440p's for a 1080p capture.
  const encoded = qualityForCapture(stream.quality, sourceSize);
  if (encoded.height !== stream.encoded.height) {
    try {
      await setHighLayerCap(track.sender, encoded, stream.codec);
      stream.encoded = encoded;
    } catch (error) {
      // If the sender is renegotiating, the next reading tries again.
      console.warn('Could not change the screen cap.', error);
    }
  }
  // Without active layers: LiveKit has moved everyone to the backup codec (someone doesn't
  // decode AV1) and the stream goes through another sender. There's nothing to measure here.
  if (active === 0 || t === null) {
    stream.previous = null;
    return;
  }

  // Really on hardware? If H.264 ends up in OpenH264 or AV1 in libaom (software), to the next
  // codec. Not when encrypted: H.264 is the only one valid for everyone (`chooseCodec`).
  if (stream.codec !== 'vp9' && !stream.encrypted && chosen) {
    const software = encodesInSoftware({
      implementation: chosen.encoderImplementation ?? null,
      powerEfficient: chosen.powerEfficientEncoder ?? null,
    });
    stream.softwareReadings = software === true ? stream.softwareReadings + 1 : 0;
    if (stream.softwareReadings >= 2) {
      await switchToNextCodec();
      return;
    }
  }

  const previous = stream.previous;
  stream.previous = { bytes, t };
  if (!previous || t <= previous.t || bytes < previous.bytes) return;
  const bitrate = ((bytes - previous.bytes) * 8 * 1000) / (t - previous.t);
  const next = nextMode(
    stream.mode,
    {
      sourceFps,
      bitrate,
      target: target ?? screenShareBitrate(stream.encoded, stream.codec),
    },
    stream.quality.fps,
  );
  const changes = next.mode !== stream.mode.mode;
  stream.mode = next;
  if (!changes) return;
  await applyMode(next.mode);
  useVoice.setState({
    stream: { codec: stream.codec, hardware: stream.hardware, mode: next.mode },
  });
}

/**
 * The bitrate cap (and, if asked, the fps) of my screen's high layer, live: without rebuilding
 * the encoder. With simulcast, the high one is the one that isn't scaled down; the low one
 * stays as it is.
 */
async function setHighLayerCap(
  sender: RTCRtpSender,
  quality: VideoQuality,
  codec: ScreenShareCodec,
  withFps = false,
): Promise<void> {
  const parameters = sender.getParameters();
  const big =
    parameters.encodings.find((layer) => (layer.scaleResolutionDownBy ?? 1) <= 1) ??
    parameters.encodings.at(-1);
  if (!big) return;
  big.maxBitrate = screenShareBitrate(quality, codec);
  if (withFps) big.maxFramerate = quality.fps;
  await sender.setParameters(parameters);
}

/**
 * Choosing the screen quality. It's remembered for next time and, if already sharing, it
 * changes on the spot: the capture adjusts and the encoder too, without asking again what to
 * share. Never above what the plan allows.
 */
export async function chooseScreenQuality(id: QualityId): Promise<void> {
  try {
    localStorage.setItem(QUALITY_KEY, id);
  } catch {
    // It's forgotten on reload. Nothing else.
  }
  useVoice.setState({ chosenQuality: id });
  if (!useVoice.getState().sharing || !maxScreenQuality) return;

  const quality = pickScreenShareQuality(id, maxScreenQuality);
  const track = myScreenTrack();
  const stream = currentStream;
  if (!track || !stream) return;
  try {
    await track.mediaStreamTrack.applyConstraints({
      width: { ideal: quality.width },
      height: { ideal: quality.height },
      frameRate: { ideal: quality.fps },
    });
    // What's captured now; if it doesn't say yet, the next reading corrects it.
    const encoded = qualityForCapture(quality, track.mediaStreamTrack.getSettings());
    if (track.sender) await setHighLayerCap(track.sender, encoded, stream.codec, true);
    // The quality doesn't change the mode: what's shown decides it (and it's measured again).
    stream.quality = quality;
    stream.encoded = encoded;
    stream.previous = null;
    await applyMode(stream.mode.mode);
    useVoice.setState({ currentQuality: quality });
  } catch (error) {
    console.warn('Could not change the screen quality.', error);
    useVoice.setState({
      error: translate('notices.qualityUnchanged', { ns: 'voice' }),
    });
  }
}

function notifyScreenShare(active: boolean): Promise<{ quality: VideoQuality }> {
  const { channelId } = useVoice.getState();
  return api.post<{ quality: VideoQuality }>(`/api/v1/channels/${channelId ?? ''}/voice/stream`, {
    active,
  });
}

/**
 * Publishes the screen's image with the codec, quality and mode that apply.
 *
 * - The bitrate cap according to quality and codec; with it, livekit-client sets
 *   `x-google-start-bitrate` at 90 %: the bandwidth estimate starts high and the image doesn't
 *   come out blurry the first seconds.
 * - How each codec goes (layers, `scalabilityMode`, backup), in `publishOptions`: H.264
 *   with a low layer; VP9 with temporal layers; AV1 in a single layer and L1T1.
 * - Whoever doesn't decode the codec receives the backup one, which LiveKit asks of the sender:
 *   with AV1, H.264 (Safari without hardware AV1); with the others, VP8 (almost nobody).
 * - **End-to-end encrypted** (all since 0.0.16): H.264 with its low layer and without backup,
 *   which livekit-client doesn't encrypt (docs/05).
 */
async function publishScreen(
  current: Room,
  image: LocalTrack,
  codec: ScreenShareCodec,
  quality: VideoQuality,
  mode: ScreenMode,
  h264Profiles: readonly string[] = [],
): Promise<void> {
  const { ParticipantEvent, VideoPreset } = await import('livekit-client');
  const settings = modeSettings(mode, codec);
  const options = publishOptions(codec, quality, {
    encrypted: current.localParticipant.isE2EEEnabled,
  });
  const low = options.lowLayer;
  image.mediaStreamTrack.contentHint = settings.contentHint;
  // H.264, only in the profiles that run on hardware: otherwise, LiveKit negotiates 42e01f and
  // Chrome encodes it with OpenH264, in software (see `hardwareH264Codecs`). It's set on
  // the just created transceiver, before the offer goes out. The same for AV1's H.264 backup,
  // which is created later, when someone asks for it.
  const h264 = hardwareH264Codecs(
    RTCRtpSender.getCapabilities('video')?.codecs ?? [],
    h264Profiles,
  );
  const chooseProfiles = (sender: RTCRtpSender): void => {
    if (!h264) return;
    const transceiver = current.engine.pcManager?.publisher
      .getTransceivers()
      .find((t) => t.sender === sender);
    try {
      transceiver?.setCodecPreferences(h264);
    } catch (error) {
      console.warn('Could not choose the H.264 profiles.', error);
    }
  };
  const onSenderCreated = (sender: RTCRtpSender, track: unknown): void => {
    if (track === image && codec === 'h264') chooseProfiles(sender);
  };
  if (options.backupCodec === 'h264') prepareBackup(image, chooseProfiles);
  current.localParticipant.on(ParticipantEvent.LocalSenderCreated, onSenderCreated);
  try {
    await current.localParticipant.publishTrack(image, {
      // Careful: for the screen, livekit-client uses `screenShareEncoding`, not
      // `videoEncoding`. With the other one everything was ignored and it went out at 15 fps
      // and ~350 kbps.
      screenShareEncoding: {
        maxBitrate: screenShareBitrate(quality, codec),
        maxFramerate: quality.fps,
        priority: 'high',
      },
      videoCodec: options.videoCodec,
      backupCodec:
        options.backupCodec === null
          ? false
          : options.backupCodec === 'vp8'
            ? true
            : { codec: options.backupCodec },
      simulcast: options.simulcast,
      ...(low
        ? {
            screenShareSimulcastLayers: [
              new VideoPreset(low.width, low.height, low.bitrate, low.fps, 'medium'),
            ],
          }
        : options.simulcast
          ? { screenShareSimulcastLayers: [] }
          : {}),
      ...(options.scalabilityMode ? { scalabilityMode: options.scalabilityMode } : {}),
      // AV1's in motion (`maintain-framerate-and-resolution`) isn't in livekit-client's types:
      // it's set at the end, with `applyMode`.
      degradationPreference:
        settings.degradationPreference === 'maintain-framerate-and-resolution'
          ? 'maintain-resolution'
          : settings.degradationPreference,
    });
  } finally {
    current.localParticipant.off(ParticipantEvent.LocalSenderCreated, onSenderCreated);
  }
}

/** The tracks whose H.264 backup has already been prepared. */
const backupPrepared = new WeakSet<object>();

/**
 * The H.264 backup (the one LiveKit asks for when someone doesn't decode AV1) is created in a
 * separate sender, and livekit-client doesn't announce it with `LocalSenderCreated`: it hooks
 * it with `setSimulcastTrackSender` right before negotiating it. There the hardware profiles
 * are set on it (without them it negotiated 42e01f and went out through OpenH264, at 720p and
 * 33 fps) and, at the end, the current mode's preference when degrading.
 */
function prepareBackup(image: LocalTrack, chooseProfiles: (sender: RTCRtpSender) => void): void {
  if (!('setSimulcastTrackSender' in image) || backupPrepared.has(image)) return;
  backupPrepared.add(image);
  const video = image as LocalVideoTrack;
  const original = video.setSimulcastTrackSender.bind(video);
  video.setSimulcastTrackSender = async (codec, sender) => {
    if (codec === 'h264') chooseProfiles(sender);
    await original(codec, sender);
    const stream = currentStream;
    if (stream) {
      await setDegradationPreference(sender, modeSettings(stream.mode.mode, stream.codec));
    }
  };
}

/**
 * The current codec has ended up in software (OpenH264, libaom) although `encodingInfo` said
 * hardware: the same capture is published again with the next one (AV1 → H.264 → VP9),
 * without asking again what to share, and it's recorded so as not to try again in this
 * browser.
 */
async function switchToNextCodec(): Promise<void> {
  const stream = currentStream;
  const track = myScreenTrack();
  const current = room;
  if (!stream || !track || !current || switchingCodec) return;
  const discarded = codecsEndingInSoftware();
  discarded.add(stream.codec);
  const { codec, hardware } = chooseCodec(stream.capabilities, discarded);
  console.warn(`${stream.codec} runs in software: the screen switches to ${codec}.`);
  try {
    localStorage.setItem(softwareKey(stream.codec), navigator.userAgent);
  } catch {
    // Without storage, it's checked again next time. Nothing else.
  }
  switchingCodec = true;
  try {
    await current.localParticipant.unpublishTrack(track, false);
    await publishScreen(
      current,
      track,
      codec,
      stream.encoded,
      stream.mode.mode,
      stream.h264Profiles,
    );
    stream.codec = codec;
    stream.hardware = hardware;
    stream.previous = null;
    stream.softwareReadings = 0;
    await applyMode(stream.mode.mode);
    useVoice.setState({ stream: { codec, hardware, mode: stream.mode.mode } });
  } catch (error) {
    console.warn(`Could not switch the screen to ${codec}.`, error);
  } finally {
    switchingCodec = false;
  }
}

/**
 * Start sharing. First permission is asked of the API (which checks the plan's screen limit
 * and grants publishing in LiveKit), and only then the browser's picker opens. If the picker
 * is cancelled, the permission is given back.
 */
export async function startScreenShare(): Promise<void> {
  const current = room;
  if (!current || useVoice.getState().sharing) return;

  let quality: VideoQuality;
  try {
    // The API returns the most the plan allows; it's shared with the chosen one if it fits.
    const { quality: max } = await notifyScreenShare(true);
    maxScreenQuality = max;
    quality = pickScreenShareQuality(useVoice.getState().chosenQuality, max);
  } catch (error) {
    useVoice.setState({ error: messageOf(error) });
    return;
  }
  // What this computer can encode, while choosing what to share (it's almost immediate).
  const capabilities = encodingCapabilities(quality, screenShareBitrate(quality, 'h264'));

  // 1. Capture: image and, if the browser and the person give it, sound.
  // The system's sound, without the processing meant for voice: noise suppression and automatic
  // gain spoil music or a video's sound. In stereo: it's music or a game's sound, not voice.
  // `restrictOwnAudio`: Chrome captures it without what sounds in the browser itself (process
  // loopback, on Windows 11 and macOS). That way the call's voices don't come back to the
  // viewer and, on Windows, it doesn't fail with a 7.1 output (docs/05, system
  // audio). Where it doesn't exist, it's ignored. On desktop the main process decides
  // (main/screen-share.ts).
  const systemAudio: AudioCaptureOptions & { restrictOwnAudio: boolean } = {
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
    channelCount: 2,
    restrictOwnAudio: true,
  };
  const capture = (withAudio: boolean) =>
    current.localParticipant.createScreenTracks({
      audio: withAudio ? systemAudio : false,
      resolution: { width: quality.width, height: quality.height, frameRate: quality.fps },
      // The same as when publishing, and it's no longer changed (see `modeSettings`).
      contentHint: 'motion',
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
      systemAudio: withAudio ? 'include' : 'exclude',
    });

  // Why the sound didn't start, if it didn't: to say so.
  let failure: unknown = null;
  /**
   * If what doesn't start is the sound, better to share without it than not to share. On
   * desktop, first, the sound in another way (main/screen-share.ts): with the same screen and
   * without asking again. Without sound, also without asking on desktop; in the browser its
   * picker comes up again.
   */
  const captureWithoutFailingAudio = async (error: unknown) => {
    failure = error;
    console.warn('The screen sound did not start.', error);
    const desktopBridge = platform.desktop();
    if (desktopBridge?.retryScreenAudio) {
      desktopBridge.retryScreenAudio();
      try {
        return await capture(true);
      } catch (other) {
        if (!isAudioFailure(other)) throw other;
        failure = other;
        console.warn('It did not start the other way either.', other);
      }
    }
    return capture(false);
  };

  let tracks: Awaited<ReturnType<typeof capture>>;
  try {
    try {
      tracks = await capture(true);
    } catch (error) {
      if (!isAudioFailure(error)) throw error;
      tracks = await captureWithoutFailingAudio(error);
    }
  } catch (error) {
    await notifyScreenShare(false).catch(() => undefined);
    // Cancelling the picker isn't an error: it's changing one's mind.
    // On desktop, closing our picker arrives as AbortError.
    const cancelled =
      error instanceof Error &&
      (error.name === 'NotAllowedError' ||
        (error.name === 'AbortError' && platform.hasNativeScreenPicker()));
    if (cancelled) return;
    console.warn('Could not capture the screen.', error);
    useVoice.setState({
      error: translate('notices.captureFailed', { ns: 'voice', error: errorName(error) }),
    });
    return;
  }

  // `kind` is a livekit-client enum: it's compared by the browser track's.
  const image = tracks.find((track) => track.mediaStreamTrack.kind === 'video');
  let sound = tracks.find((track) => track.mediaStreamTrack.kind === 'audio');
  // On macOS, without the "System audio recording" permission, the track arrives already
  // ended, without an error and without a sample.
  if (sound?.mediaStreamTrack.readyState === 'ended') {
    sound.stop();
    sound = undefined;
    failure ??= new DOMException('System audio track ended before starting', 'NotAllowedError');
  }
  // Only if it was asked for and there's none: without the sound checkbox, or sharing a window
  // in the browser, there's nothing to warn about.
  if (failure !== null && !sound) {
    useVoice.setState({
      error: isHandsFree(microphoneTrack()?.mediaStreamTrack.label ?? '')
        ? translate('notices.noSystemAudioHandsFree', {
            ns: 'voice',
            error: errorName(failure),
          })
        : translate('notices.noSystemAudio', { ns: 'voice', error: errorName(failure) }),
    });
  }

  // 2. Publish the image. Without it there's nothing to share.
  // The codec, the best the computer does on hardware (AV1, H.264 High…), and the mode,
  // according to what's shared: a game's window starts in motion (docs/05).
  // End-to-end encrypted (all since 0.0.16), always H.264 (`chooseCodec`).
  const known = await capabilities;
  const discarded = codecsEndingInSoftware();
  const encrypted = current.localParticipant.isE2EEEnabled;
  let { codec, hardware } = chooseCodec(known, discarded, { encrypted });
  const h264Profiles = h264ProfilesToOffer(known.hardwareH264Profiles);
  const mode = initialMode({
    game: useLocalGame.getState().game,
    source: recentlyChosenSource(),
  });
  // The capture doesn't upscale a screen smaller than the quality: the bitrate cap (and the
  // low layer) go with what's really captured. If it doesn't say yet, the chosen one, and the
  // first stream reading corrects it (`watchStream`).
  const encoded = image
    ? qualityForCapture(quality, image.mediaStreamTrack.getSettings())
    : quality;
  try {
    if (!image) throw new Error('The capture has no image.');
    // If the server doesn't accept the codec or the profile, the next one (AV1 → H.264 → VP9):
    // better that than not sharing. Encrypted there's no next one: only H.264 is valid for all.
    for (;;) {
      try {
        await publishScreen(current, image, codec, encoded, mode, h264Profiles);
        break;
      } catch (error) {
        if (codec === 'vp9' || encrypted) throw error;
        discarded.add(codec);
        const next = chooseCodec(known, discarded);
        console.warn(`Could not publish the screen in ${codec}; trying ${next.codec}.`, error);
        ({ codec, hardware } = next);
      }
    }
  } catch (error) {
    for (const track of tracks) track.stop();
    await notifyScreenShare(false).catch(() => undefined);
    console.warn('Could not share the screen.', error);
    useVoice.setState({
      error: translate('notices.shareFailed', { ns: 'voice', error: errorName(error) }),
    });
    return;
  }

  // Already published: the real mode (livekit-client forces `motion` with VP9) and measuring
  // what's shown, to change it by itself only if it changes.
  stopWatchingStream();
  currentStream = {
    codec,
    hardware,
    encrypted,
    quality,
    encoded,
    mode: { mode, streak: 0 },
    previous: null,
    softwareReadings: 0,
    capabilities: known,
    h264Profiles,
  };
  await applyMode(mode);
  streamTimer = setInterval(() => {
    void watchStream();
  }, STREAM_READ_INTERVAL_MS);
  useVoice.setState({ currentQuality: quality, stream: { codec, hardware, mode } });

  // 3. The sound, separately: if it fails, the screen stays shared and it's said why.
  if (sound) {
    try {
      await current.localParticipant.publishTrack(sound, {
        // It's music or a game's audio, not voice: in stereo, without DTX (which cuts what it
        // considers silence), without RED, and with a music bitrate.
        forceStereo: true,
        dtx: false,
        red: false,
        audioPreset: { maxBitrate: 128_000 },
      });
    } catch (error) {
      sound.stop();
      console.warn('Could not share the screen sound.', error);
      useVoice.setState({
        error: translate('notices.sharedWithoutAudio', { ns: 'voice', error: errorName(error) }),
      });
    }
  }
}

/**
 * Whether what didn't start when capturing the screen is the sound, not the image. On
 * Windows, with the output loopback and a 7.1 output, for example (docs/05).
 */
function isAudioFailure(error: unknown): boolean {
  return (
    error instanceof Error && error.name === 'NotReadableError' && /audio/i.test(error.message)
  );
}

/** An error's technical name, so that a notice says something useful and can be searched. */
function errorName(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

export async function stopScreenShare(): Promise<void> {
  // Once, when stopping it: it also arrives here when stopped from the browser's bar.
  if (useVoice.getState().sharing && room) {
    playScreenSound({ starts: false, mine: true, ofRoom: room, stillInRoom: true });
  }
  stopWatchingStream();
  // Its warning (above the plan) goes with it; the camera's, if any, stays.
  setWarning('screen', null);
  useVoice.setState({ sharing: false, currentQuality: null, stream: null });
  if (useVoice.getState().watching === useGatewayStore.getState().user?.id) {
    useVoice.setState({ watching: null });
  }
  // The image and its sound, both: they were published separately.
  const local = room?.localParticipant;
  for (const publication of [...(local?.trackPublications.values() ?? [])]) {
    const source: string = publication.source;
    if ((source === 'screen_share' || source === 'screen_share_audio') && publication.track) {
      await local?.unpublishTrack(publication.track, true).catch(() => undefined);
    }
  }
  await notifyScreenShare(false).catch(() => undefined);
}

/** Watch someone's screen (or stop watching it, with null). Only then is it downloaded. */
export function watchScreen(userId: string | null): void {
  useVoice.setState({ watching: userId });
  adjustSubscriptions();
}

// --- Camera (only in DM and group calls: the token doesn't grant it in servers) ---

/**
 * Turns my camera on or off. At the plan's quality, with simulcast (docs/05): whoever sees it
 * small receives the small layer.
 *
 * In **VP8**, which every browser decodes: with end-to-end encryption, livekit-client doesn't
 * publish backup codecs (`backupCodec`), so the camera's codec has to work for everyone
 * watching (docs/05). It's the one it already used by default; here it's said.
 */
export async function toggleCamera(): Promise<void> {
  const current = room;
  if (!current) return;
  const turnOn = !useVoice.getState().cameraOn;
  // The server withdrew it for going above my plan (docs/05): until it ends, the room's
  // permission doesn't carry it. It's said why instead of trying.
  if (turnOn && cameraRevokedUntil !== null && cameraRevokedUntil > Date.now()) {
    useVoice.setState({
      error: translate('notices.cameraSuspended', {
        ns: 'voice',
        time: formatter().time(cameraRevokedUntil),
      }),
    });
    return;
  }
  // The same sum the server does when watching it (`maxCameraQuality`, docs/05).
  const plan = useSubscription.getState().subscription?.plan ?? 'free';
  const quality = getEntitlements({ tier: useVoice.getState().tier }, plan).maxCameraQuality;
  try {
    await current.localParticipant.setCameraEnabled(
      turnOn,
      { resolution: { width: quality.width, height: quality.height, frameRate: quality.fps } },
      {
        simulcast: true,
        videoCodec: 'vp8',
        // The high layer's cap, from the same table with which the API checks what those
        // watching it measure (`cameraBitrate`, @klang/shared): livekit-client's.
        videoEncoding: { maxBitrate: cameraBitrate(quality), maxFramerate: quality.fps },
      },
    );
    // Turning it off mutes it without unpublishing it: the state is set here, not in the events.
    useVoice.setState((state) => ({ cameraOn: turnOn, camerasVersion: state.camerasVersion + 1 }));
  } catch (error) {
    useVoice.setState({
      error:
        errorName(error) === 'NotAllowedError'
          ? translate('notices.cameraNoPermission', { ns: 'voice' })
          : translate('notices.cameraFailed', { ns: 'voice' }),
    });
  }
}

/**
 * The camera the server has withdrawn from me (`CAMERA_REVOKED`). LiveKit has already
 * unpublished it when removing my permission (and with that the capture is released); if it
 * were still published, it's turned off.
 */
async function turnCameraOff(): Promise<void> {
  const current = room;
  if (!current) return;
  await current.localParticipant.setCameraEnabled(false).catch(() => undefined);
  // Its warning goes with it; the screen's, if any, stays.
  setWarning('camera', null);
  useVoice.setState((state) => ({ cameraOn: false, camerasVersion: state.camerasVersion + 1 }));
}

/**
 * Someone's camera track, if it's arriving and turned on; mine, if it's me. A camera turned
 * off is still published but muted: for the tiles, there's no video.
 */
export function cameraTrack(userId: string): LiveKitTrack | undefined {
  const track =
    userId === room?.localParticipant.identity
      ? room.localParticipant.getTrackPublication(
          'camera' as Parameters<Room['localParticipant']['getTrackPublication']>[0],
        )?.track
      : cameraTracks.get(userId);
  return track && !track.isMuted ? track : undefined;
}

/**
 * The screen I'm watching, for the network panel: the whole screen's height (the high
 * layer's) and the viewer's size on the page, which the layer adaptive stream asks for depends
 * on. Null if I'm not watching any.
 */
export function watchedScreen(): {
  readonly height: number | null;
  readonly viewer: { readonly width: number; readonly height: number } | null;
} | null {
  const { watching } = useVoice.getState();
  if (watching === null || !room) return null;
  const publication = room.remoteParticipants
    .get(watching)
    ?.getTrackPublication(
      'screen_share' as Parameters<Room['localParticipant']['getTrackPublication']>[0],
    );
  const element = screenTracks.get(watching)?.attachedElements[0];
  return {
    height: publication?.dimensions?.height ?? null,
    viewer: element ? { width: element.clientWidth, height: element.clientHeight } : null,
  };
}

/** Someone's screen track, if it's arriving; mine, if it's me. */
export function screenTrack(userId: string): LiveKitTrack | undefined {
  if (userId === room?.localParticipant.identity) {
    return room.localParticipant.getTrackPublication(
      'screen_share' as Parameters<Room['localParticipant']['getTrackPublication']>[0],
    )?.track;
  }
  return screenTracks.get(userId);
}

/**
 * Whether a microphone is a Bluetooth headset's in hands-free mode. Windows calls them "…
 * Hands-Free AG Audio" (or `Manos libres`). Using it switches the headset to phone quality
 * (mono, 16 kHz) and removes the stereo output, so Chrome can no longer capture the system
 * sound when sharing the whole screen.
 */
export function isHandsFree(label: string): boolean {
  return /hands-?free|manos libres/i.test(label);
}

// --- Sounds ---

/** Someone joins or leaves my channel (mine sounds separately, on connecting and leaving). */
gateway.subscribeVoice((event, previous) => {
  const { connection, channelId, deafened } = useVoice.getState();
  if (connection !== 'connected' || channelId === null) return;
  if (event.userId === useGatewayStore.getState().user?.id) return;
  const sound = soundForPeer({
    wasThere: previous?.channelId === channelId,
    isThere: event.channelId === channelId,
    deafened,
  });
  if (sound) playSound(sound);
});

/** The screen thing of someone in the room (or mine), if it should sound. */
function playScreenSound(change: {
  readonly starts: boolean;
  readonly mine: boolean;
  readonly ofRoom: Room;
  readonly stillInRoom: boolean;
}): void {
  const { connection, deafened } = useVoice.getState();
  const sound = soundForScreenShare({
    starts: change.starts,
    mine: change.mine,
    // Of the current room and already inside: what was being shared when joining isn't new.
    connected: connection === 'connected' && room === change.ofRoom,
    stillInRoom: change.stillInRoom,
    deafened,
  });
  if (sound) playSound(sound);
}

// --- Voice moderation (docs/05) ---

/**
 * Server-mute or server-deafen someone, move them to another channel or disconnect them
 * (`channelId: null`). The server checks the permission and the hierarchy; if it says no, the
 * reason is shown like any other voice notice.
 */
export async function moderateVoice(
  guildId: string,
  userId: string,
  change: { mute?: boolean; deaf?: boolean; channelId?: string | null },
): Promise<void> {
  try {
    await api.patch(`/api/v1/guilds/${guildId}/voice-states/${userId}`, change);
  } catch (error) {
    useVoice.setState({ error: messageOf(error) });
  }
}
