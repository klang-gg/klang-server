/**
 * Klang's sounds: voice (join, leave, mute, deafen, press and release the push-to-talk key),
 * the screen (start and stop sharing), the call tones (incoming and outgoing), the one of a
 * message that reaches you and the one for celebrating a purchase.
 *
 * How they sound is in `synthesis.ts`: they all come from the same three-note motif and the
 * same timbre, synthesized, without files to download or third-party licences. Here it's
 * decided whether they sound and they're played: each one is rendered once to an AudioBuffer
 * (the first time it's needed, and the others in the browser's idle time) and from there it
 * comes out instantly.
 *
 * They respect:
 *  - a switch per group in Settings › Voice (remembered in this browser);
 *  - the output volume in Settings › Voice (at most 100 %: a notification sound isn't amplified)
 *    and its output device, if the browser lets it be chosen;
 *  - deafened, "Do not disturb" and the rest of each case, decided by whoever calls `sonar`
 *    (voice-sounds.ts) or `playMessageSound` (desktop.ts).
 */

import { useGatewayStore } from '@klang/client/gateway-store';

import { outputContext } from './audio-output.js';
import { readItem } from './stored-item.js';
import { SOUND_RECIPES, renderSound, type SoundName } from './synthesis.js';

export type Sound =
  | 'join'
  | 'leave'
  | 'mute'
  | 'unmute'
  | 'deafen'
  | 'undeafen'
  | 'share'
  | 'stopSharing'
  | 'talk'
  | 'stopTalking';

export type Tone = 'incoming' | 'outgoing';

/** The groups that can be turned off separately in Settings › Voice. */
export type SoundGroup = 'voice' | 'screen' | 'calls';

const GROUP: Readonly<Record<Sound, SoundGroup>> = {
  join: 'voice',
  leave: 'voice',
  mute: 'voice',
  unmute: 'voice',
  deafen: 'voice',
  undeafen: 'voice',
  share: 'screen',
  stopSharing: 'screen',
  talk: 'voice',
  stopTalking: 'voice',
};

/**
 * The push-to-talk ones: with quick presses, the next one turns off the previous one instead
 * of adding to it and piling up.
 */
const OF_THE_KEY: ReadonlySet<Sound> = new Set(['talk', 'stopTalking']);

const OF_THE_TONE: Readonly<Record<Tone, SoundName>> = {
  incoming: 'incomingTone',
  outgoing: 'outgoingTone',
};

const KEY: Readonly<Record<SoundGroup, string>> = {
  voice: 'klang:sounds:voice',
  screen: 'klang:sounds:screen',
  calls: 'klang:sounds:calls',
};

export function isSoundGroupEnabled(group: SoundGroup): boolean {
  try {
    return readItem(localStorage, KEY[group]) !== '0';
  } catch {
    return true;
  }
}

export function setSoundGroupEnabled(group: SoundGroup, enabled: boolean): void {
  try {
    localStorage.setItem(KEY[group], enabled ? '1' : '0');
  } catch {
    // It applies anyway while the page lasts.
  }
}

/** What's played and can be stopped (a tone). */
export interface Playback {
  /** It fades out in an instant, without a click. */
  stop(): void;
}

/** What the engine needs from the browser. In tests, a double. */
export interface SoundOutput {
  play(name: SoundName, options: { loop: boolean; volume: number }): Playback;
}

export interface SoundEngine {
  readonly playSound: (sound: Sound) => void;
  /** Starts a looping tone. If that one was already sounding, nothing; if another, it switches. */
  readonly startTone: (tone: Tone) => void;
  readonly stopTone: () => void;
  /** One round of the tone, without looping: to hear it in Settings. */
  readonly previewTone: (tone: Tone) => void;
  /** The tone sounding now, if any. */
  readonly currentTone: () => Tone | null;
  /**
   * What was bought has just arrived (components/celebration.tsx). Without a group in Settings ›
   * Voice: it isn't voice's, and it's the answer to something you've just done yourself.
   */
  readonly celebrate: () => void;
  /**
   * A message that sounds has reached you (the decision, in message-alerts.ts). Without a
   * group in Settings › Voice: its switch is the one in Settings › Notifications, in the account.
   * A burst sounds once: if it sounded less than `MESSAGE_SOUND_GAP_MS` ago, nothing.
   */
  readonly playMessageSound: () => void;
}

/**
 * What has to pass between two message sounds. Ten messages in a row (someone writing in
 * pieces, a lively group) sound once and not ten times; after two seconds of calm, the next
 * one sounds again.
 */
export const MESSAGE_SOUND_GAP_MS = 2_000;

/**
 * The engine, with what decides whether it sounds separate from what makes it sound.
 *
 * `volumen` is the final factor (0 to 1): with 0 nothing is played, nor is the context created.
 */
export function createSoundEngine(dependencies: {
  readonly output: () => SoundOutput | null;
  readonly isEnabled: (group: SoundGroup) => boolean;
  readonly volume: () => number;
  /** The clock, in milliseconds; in tests, one moved by hand. */
  readonly now?: () => number;
}): SoundEngine {
  let tone: { kind: Tone; playback: Playback | null } | null = null;
  let ofTheKey: Playback | null = null;
  const now = dependencies.now ?? Date.now;
  let lastMessage = -Infinity;

  const play = (name: SoundName, loop: boolean): Playback | null => {
    const volume = dependencies.volume();
    if (volume <= 0) return null;
    try {
      return dependencies.output()?.play(name, { loop, volume }) ?? null;
    } catch {
      // Without Web Audio there are no sounds; everything else stays the same.
      return null;
    }
  };

  const stopTone = (): void => {
    tone?.playback?.stop();
    tone = null;
  };

  return {
    playSound: (sound) => {
      if (!dependencies.isEnabled(GROUP[sound])) return;
      if (!OF_THE_KEY.has(sound)) {
        play(sound, false);
        return;
      }
      try {
        ofTheKey?.stop();
      } catch {
        // It had already finished: nothing to turn off.
      }
      ofTheKey = play(sound, false);
    },
    startTone: (kind) => {
      if (tone?.kind === kind) return;
      stopTone();
      // Noted even if turned off: that way stopping and switching it keep working the same.
      tone = {
        kind,
        playback: dependencies.isEnabled('calls') ? play(OF_THE_TONE[kind], true) : null,
      };
    },
    stopTone,
    previewTone: (kind) => {
      play(OF_THE_TONE[kind], false);
    },
    currentTone: () => tone?.kind ?? null,
    celebrate: () => {
      play('purchased', false);
    },
    playMessageSound: () => {
      const at = now();
      if (at - lastMessage < MESSAGE_SOUND_GAP_MS) return;
      // It counts even if it isn't heard (volume at zero): the burst is the same.
      lastMessage = at;
      play('message', false);
    },
  };
}

// --- The real output, with Web Audio ---

/** The rate they're rendered at; the context converts them to its own if it's another. */
const SAMPLE_RATE = 48_000;
/** How long a tone takes to fade out when stopped: short, but without a click. */
const FADE_OUT_S = 0.08;

const samples = new Map<SoundName, Float32Array<ArrayBuffer>>();

function samplesOf(name: SoundName): Float32Array<ArrayBuffer> {
  let rendered = samples.get(name);
  if (!rendered) {
    rendered = renderSound(name, SAMPLE_RATE);
    samples.set(name, rendered);
  }
  return rendered;
}

/**
 * Rendering one costs 5 to 25 ms. The first one requested is done on the spot; the others,
 * one by one when the browser has nothing better to do, so that none waits when sounding for
 * the first time.
 */
let prewarming = false;
function prewarm(): void {
  if (prewarming || typeof requestIdleCallback !== 'function') return;
  prewarming = true;
  const pending = (Object.keys(SOUND_RECIPES) as SoundName[]).filter((n) => !samples.has(n));
  const next = (): void => {
    const name = pending.shift();
    if (name === undefined) return;
    samplesOf(name);
    requestIdleCallback(next, { timeout: 5_000 });
  };
  requestIdleCallback(next, { timeout: 5_000 });
}

const buffers = new Map<SoundName, AudioBuffer>();

const webAudio: SoundOutput = {
  play(name, { loop, volume }) {
    // The one of the voices boosted above 100 %, which goes out through the same device as the
    // voices if the browser lets it, and resumes if the browser had it paused (audio-output.ts).
    const ctx = outputContext();
    if (!ctx) throw new Error('No Web Audio.');

    let buffer = buffers.get(name);
    if (!buffer) {
      const data = samplesOf(name);
      buffer = ctx.createBuffer(1, data.length, SAMPLE_RATE);
      buffer.copyToChannel(data, 0);
      buffers.set(name, buffer);
    }
    prewarm();

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = loop;
    const gain = ctx.createGain();
    gain.gain.value = volume;
    source.connect(gain).connect(ctx.destination);
    source.start();

    return {
      stop() {
        const now = ctx.currentTime;
        gain.gain.cancelScheduledValues(now);
        gain.gain.setValueAtTime(gain.gain.value, now);
        gain.gain.linearRampToValueAtTime(0, now + FADE_OUT_S);
        source.stop(now + FADE_OUT_S + 0.01);
      },
    };
  },
};

/** The output volume in Settings › Voice, without going beyond 100 %. */
function outputVolume(): number {
  const chosen = useGatewayStore.getState().settings?.outputVolume ?? 100;
  return Math.min(100, Math.max(0, chosen)) / 100;
}

const engine = createSoundEngine({
  output: () => (typeof AudioContext === 'undefined' ? null : webAudio),
  isEnabled: isSoundGroupEnabled,
  volume: outputVolume,
});

// One by one (not destructured) so that renaming the engine's methods and these exports stay
// independent.
export const playSound = engine.playSound;
export const startTone = engine.startTone;
export const stopTone = engine.stopTone;
export const previewTone = engine.previewTone;
export const playCelebration = engine.celebrate;
export const playMessageSound = engine.playMessageSound;

/** The voice ones, as before there were groups. */
export const voiceSoundsEnabled = (): boolean => isSoundGroupEnabled('voice');
export const setVoiceSoundsEnabled = (enabled: boolean): void => {
  setSoundGroupEnabled('voice', enabled);
};
