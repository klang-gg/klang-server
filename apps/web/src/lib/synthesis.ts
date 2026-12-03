/**
 * Klang's voice: the app's sounds, synthesized here, without files.
 *
 * Everything comes from **a three-note motif**, D – A – F♯ (tonic, fifth and third of D
 * major) in a short-short-long rhythm: it goes up a fifth, which calls, and down to the
 * third, which settles. It's the signature: the ringtone plays it whole, and the rest of the
 * sounds are pieces or variations of it, so they all sound alike without sounding the same:
 *
 *  - join: the head of the motif, D → A (up a fifth). Leave, the other way round.
 *  - muting yourself: A → F♯ (down to the third, it closes); unmuting, the other way round.
 *  - deafening yourself: the chord going down, an octave lower (it's about your ears);
 *    undeafening, going up.
 *  - screen share: the open motif, D – A – F♯ an octave up (a window opens); stopping the
 *    share, going down and more muted.
 *  - incoming call: a sway D – A – F♯ – A, again D – A, and it settles on the upper D, in a
 *    loop. It insists by repeating, not by going up.
 *  - outgoing call: the motif once, slow and round, with more silence: it's what whoever
 *    waits hears, not what has to get them out of their chair.
 *  - push to talk: a single note, short and very quiet, heard every time you press: the D on
 *    press (you can be heard) and the A below on release (it closes, a fourth down). It's the
 *    smallest of all: a tap, not an alert.
 *  - a message: the end of the incoming tone, A → upper D (up a fourth and settles on the
 *    tonic), small and quick. It's the call in miniature: "someone's looking for you", but
 *    without insisting, because it can sound many times a day. Mentions sound the same, as
 *    in Discord: both are "someone wrote to you", and what tells them apart is already seen.
 *
 * The timbre is a soft marimba: a ratio-1 FM with a low index (warm body; the strike barely
 * shines and rounds off in 50 ms), a very faint trace of bell at 2.756× and a low-pass at
 * ~2.4 kHz that takes off the edge. 12 ms cosine attack and cosine ending: not a single
 * click. On top, a small room (four combs and two all-passes, a reduced Freeverb) between 11
 * and 19 dB below the direct sound: air, not echo. The first version was an octave higher
 * and with a mallet at 4×: it sounded shrill (October 2026).
 *
 * It's pure code, without Web Audio: it returns the samples, which the app turns into an
 * AudioBuffer the first time and the `apps/web/scripts/sounds-to-wav.mjs` script writes as
 * WAV. What's heard in the app and in the WAVs is exactly the same.
 */

export type SoundName =
  | 'join'
  | 'leave'
  | 'mute'
  | 'unmute'
  | 'deafen'
  | 'undeafen'
  | 'share'
  | 'stopSharing'
  | 'talk'
  | 'stopTalking'
  | 'incomingTone'
  | 'outgoingTone'
  | 'purchased'
  | 'message';

interface Note {
  /** When it starts, in seconds. */
  readonly start: number;
  /** The pitch, in MIDI (69 = A 440). */
  readonly midi: number;
  /** How long it rings until it fades out, in seconds. */
  readonly duration: number;
  /** How hard it's played, from 0 to 1. */
  readonly velocity: number;
}

interface Recipe {
  readonly notes: readonly Note[];
  /** The FM index: more, brighter. */
  readonly brightness: number;
  /** How much room is mixed in, from 0 to 1. */
  readonly room: number;
  /**
   * How long what's rendered lasts. In a tone, the loop period: the room's tail that goes
   * past it is added to the beginning, and the loop has no seam.
   */
  readonly duration: number;
  /** Whether it's a tone that repeats. */
  readonly loop: boolean;
  /**
   * How loud it sounds, as the RMS of the part that sounds. That way they all have a
   * coherent volume even if some have more notes than others.
   */
  readonly volume: number;
}

// The motif's notes (D major) in their octaves. Everything is an octave below the first
// version, which sounded high and shrill (October 2026): the highest it sounds is
// the F♯ of the fifth octave (740 Hz).
const D3 = 50;
const FS3 = 54;
const A3 = 57;
const D4 = 62;
const FS4 = 66;
const A4 = 69;
const D5 = 74;
const FS5 = 78;

/** The volume of each family: the tones, a bit more; muting yourself, the least. */
const ALERT_VOLUME = 0.07;
const SMALL_VOLUME = 0.05;
const TONE_VOLUME = 0.095;
const WAITING_VOLUME = 0.06;
/** Push to talk sounds with each press: it has to be almost a whisper. */
const KEY_VOLUME = 0.032;
/**
 * A message can sound dozens of times a day: somewhat below joining voice, but above muting
 * yourself, which is the response to something you've just done.
 */
const MESSAGE_VOLUME = 0.058;

export const SOUND_RECIPES: Readonly<Record<SoundName, Recipe>> = {
  join: {
    notes: [
      { start: 0, midi: D4, duration: 0.32, velocity: 0.8 },
      { start: 0.085, midi: A4, duration: 0.55, velocity: 1 },
    ],
    brightness: 0.65,
    room: 0.18,
    duration: 1.1,
    loop: false,
    volume: ALERT_VOLUME,
  },
  leave: {
    notes: [
      { start: 0, midi: A4, duration: 0.3, velocity: 0.85 },
      { start: 0.1, midi: D4, duration: 0.5, velocity: 0.9 },
    ],
    brightness: 0.7,
    room: 0.18,
    duration: 1.1,
    loop: false,
    volume: ALERT_VOLUME * 0.9,
  },
  mute: {
    notes: [
      { start: 0, midi: A4, duration: 0.16, velocity: 0.75 },
      { start: 0.06, midi: FS4, duration: 0.28, velocity: 0.85 },
    ],
    brightness: 0.6,
    room: 0.12,
    duration: 0.7,
    loop: false,
    volume: SMALL_VOLUME,
  },
  unmute: {
    notes: [
      { start: 0, midi: FS4, duration: 0.16, velocity: 0.75 },
      { start: 0.06, midi: A4, duration: 0.28, velocity: 0.9 },
    ],
    brightness: 0.75,
    room: 0.12,
    duration: 0.7,
    loop: false,
    volume: SMALL_VOLUME,
  },
  deafen: {
    notes: [
      { start: 0, midi: A3, duration: 0.22, velocity: 0.8 },
      { start: 0.07, midi: FS3, duration: 0.22, velocity: 0.8 },
      { start: 0.14, midi: D3, duration: 0.5, velocity: 0.95 },
    ],
    brightness: 0.55,
    room: 0.14,
    duration: 1,
    loop: false,
    volume: SMALL_VOLUME * 1.15,
  },
  undeafen: {
    notes: [
      { start: 0, midi: D3, duration: 0.22, velocity: 0.8 },
      { start: 0.07, midi: FS3, duration: 0.22, velocity: 0.85 },
      { start: 0.14, midi: A3, duration: 0.5, velocity: 0.95 },
    ],
    brightness: 0.7,
    room: 0.14,
    duration: 1,
    loop: false,
    volume: SMALL_VOLUME * 1.15,
  },
  share: {
    notes: [
      { start: 0, midi: D4, duration: 0.28, velocity: 0.7 },
      { start: 0.07, midi: A4, duration: 0.3, velocity: 0.8 },
      { start: 0.14, midi: FS5, duration: 0.75, velocity: 0.9 },
    ],
    brightness: 0.8,
    room: 0.24,
    duration: 1.5,
    loop: false,
    volume: ALERT_VOLUME,
  },
  stopSharing: {
    notes: [
      { start: 0, midi: FS5, duration: 0.24, velocity: 0.65 },
      { start: 0.08, midi: A4, duration: 0.28, velocity: 0.75 },
      { start: 0.16, midi: D4, duration: 0.55, velocity: 0.85 },
    ],
    brightness: 0.8,
    room: 0.2,
    duration: 1.3,
    loop: false,
    volume: ALERT_VOLUME * 0.9,
  },
  talk: {
    notes: [{ start: 0, midi: D4, duration: 0.12, velocity: 0.9 }],
    brightness: 0.45,
    room: 0.06,
    duration: 0.3,
    loop: false,
    volume: KEY_VOLUME,
  },
  stopTalking: {
    notes: [{ start: 0, midi: A3, duration: 0.12, velocity: 0.85 }],
    brightness: 0.4,
    room: 0.06,
    duration: 0.3,
    loop: false,
    volume: KEY_VOLUME * 0.9,
  },
  incomingTone: {
    // A calm sway at ~100 bpm: D–A–F♯–A, again D–A, and it settles on the upper D, which is
    // left ringing. It insists by repeating, not by shrieking.
    notes: [
      { start: 0, midi: D4, duration: 0.34, velocity: 0.8 },
      { start: 0.15, midi: A4, duration: 0.34, velocity: 0.85 },
      { start: 0.3, midi: FS4, duration: 0.34, velocity: 0.8 },
      { start: 0.45, midi: A4, duration: 0.4, velocity: 0.85 },
      { start: 0.75, midi: D4, duration: 0.34, velocity: 0.8 },
      { start: 0.9, midi: A4, duration: 0.34, velocity: 0.85 },
      { start: 1.05, midi: D5, duration: 1.1, velocity: 0.95 },
    ],
    brightness: 0.55,
    room: 0.22,
    duration: 3,
    loop: true,
    volume: TONE_VOLUME,
  },
  outgoingTone: {
    notes: [
      { start: 0, midi: D4, duration: 0.42, velocity: 0.75 },
      { start: 0.2, midi: A4, duration: 0.42, velocity: 0.8 },
      { start: 0.4, midi: FS4, duration: 1.1, velocity: 0.9 },
    ],
    brightness: 0.35,
    room: 0.24,
    duration: 3.2,
    loop: true,
    volume: WAITING_VOLUME,
  },
  purchased: {
    // When what was bought arrives (components/celebration.tsx): the whole motif upwards,
    // D–A–D–F♯, over a low A, and the upper F♯ left ringing. Once and briefly: it's the
    // happiest Klang sounds, but it's still an alert.
    notes: [
      { start: 0, midi: A3, duration: 0.6, velocity: 0.55 },
      { start: 0, midi: D4, duration: 0.24, velocity: 0.75 },
      { start: 0.08, midi: A4, duration: 0.26, velocity: 0.8 },
      { start: 0.16, midi: D5, duration: 0.3, velocity: 0.85 },
      { start: 0.26, midi: FS5, duration: 0.95, velocity: 0.95 },
    ],
    brightness: 0.85,
    room: 0.28,
    duration: 1.8,
    loop: false,
    volume: ALERT_VOLUME,
  },
  message: {
    // Someone wrote to you (lib/message-alerts.ts): A → upper D, the end of the incoming
    // tone, with the first note brushed and the second settled. Short (heard whole in half a
    // second) and with little room, so that ten a day don't get tiring.
    notes: [
      { start: 0, midi: A4, duration: 0.14, velocity: 0.7 },
      { start: 0.075, midi: D5, duration: 0.4, velocity: 0.9 },
    ],
    brightness: 0.6,
    room: 0.16,
    duration: 0.9,
    loop: false,
    volume: MESSAGE_VOLUME,
  },
};

/**
 * How much of the room is mixed in per unit of `sala`. The room returns somewhat more energy
 * than it receives (+3 to +7 dB): with this, a `sala` of 0.2 ends up about 12 dB below the
 * direct sound, which is a small room and not a cathedral.
 */
const ROOM_GAIN = 0.6;

/** The peak cap: whatever is above this is lowered as a whole, not clipped. */
const MAX_PEAK = 0.89;

function hertz(midi: number): number {
  return 440 * 2 ** ((midi - 69) / 12);
}

/** Half a cosine rise: without the step that clicks. */
function ramp(x: number): number {
  return 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, Math.max(0, x)));
}

/** Adds a "marimba glass" note into `output`. */
function play(output: Float32Array, note: Note, brightness: number, sampleRate: number): void {
  const f = hertz(note.midi);
  const start = Math.round(note.start * sampleRate);
  // The note is left ringing almost twice its "duration" and fades out in cosine.
  const length = Math.round(note.duration * 1.8 * sampleRate);
  const attack = 0.012;
  const decay = note.duration * 0.4;
  const bellDecay = note.duration * 0.3 + 0.05;
  const w = 2 * Math.PI * f;

  for (let i = 0; i < length; i++) {
    const target = start + i;
    if (target >= output.length) break;
    const t = i / sampleRate;
    const end = 1 - ramp((i - length * 0.7) / (length * 0.3));
    const envelope = ramp(t / attack) * Math.exp(-t / decay) * end;
    const index = brightness * (0.6 * Math.exp(-t / 0.05) + 0.15);
    const body = Math.sin(w * t + index * Math.sin(w * t));
    const bell = 0.03 * brightness * Math.exp(-t / bellDecay) * Math.sin(2.756 * w * t);
    output[target] = (output[target] ?? 0) + note.velocity * envelope * (body + bell);
  }
}

/** A small room: Freeverb reduced to mono (four combs and two all-passes). */
function room(dry: Float32Array, sampleRate: number): Float32Array {
  const scale = sampleRate / 44_100;
  const combs = [1116, 1188, 1277, 1356].map((d) => ({
    buffer: new Float32Array(Math.round(d * scale)),
    i: 0,
    filter: 0,
  }));
  const allPasses = [556, 441].map((d) => ({
    buffer: new Float32Array(Math.round(d * scale)),
    i: 0,
  }));
  const feedback = 0.78;
  const damping = 0.3;
  const preDelay = Math.round(0.015 * sampleRate);
  const wet = new Float32Array(dry.length);

  for (let n = 0; n < dry.length; n++) {
    const input = n >= preDelay ? (dry[n - preDelay] ?? 0) * 0.25 : 0;
    let sum = 0;
    for (const comb of combs) {
      const output = comb.buffer[comb.i] ?? 0;
      comb.filter = output * (1 - damping) + comb.filter * damping;
      comb.buffer[comb.i] = input + comb.filter * feedback;
      comb.i = (comb.i + 1) % comb.buffer.length;
      sum += output;
    }
    for (const filter of allPasses) {
      const stored = filter.buffer[filter.i] ?? 0;
      const output = -sum + stored;
      filter.buffer[filter.i] = sum + stored * 0.5;
      filter.i = (filter.i + 1) % filter.buffer.length;
      sum = output;
    }
    wet[n] = sum;
  }
  return wet;
}

/** Removes DC and the lowest end (a one-pole high-pass, at ~90 Hz). */
function highPass(samples: Float32Array, sampleRate: number): void {
  const r = Math.exp((-2 * Math.PI * 90) / sampleRate);
  let x1 = 0;
  let y1 = 0;
  for (let n = 0; n < samples.length; n++) {
    const x = samples[n] ?? 0;
    const y = x - x1 + r * y1;
    x1 = x;
    y1 = y;
    samples[n] = y;
  }
}

/**
 * Rounds off the highs: two low-pass poles at ~2.4 kHz. Without this, the FM's harmonics
 * gave an edge that got tiring by the third ring.
 */
function lowPass(samples: Float32Array, sampleRate: number): void {
  const a = 1 - Math.exp((-2 * Math.PI * 2400) / sampleRate);
  let y1 = 0;
  let y2 = 0;
  for (let n = 0; n < samples.length; n++) {
    y1 += a * ((samples[n] ?? 0) - y1);
    y2 += a * (y1 - y2);
    samples[n] = y2;
  }
}

/** How loud it really sounds: the RMS of what is above -40 dB from the peak. */
function rms(samples: Float32Array): number {
  let peak = 0;
  for (const m of samples) peak = Math.max(peak, Math.abs(m));
  const threshold = peak * 0.01;
  let sum = 0;
  let count = 0;
  for (const m of samples) {
    if (Math.abs(m) < threshold) continue;
    sum += m * m;
    count++;
  }
  return count === 0 ? 0 : Math.sqrt(sum / count);
}

/**
 * A sound's samples, in mono and between -1 and 1, at the requested sample rate. For a tone,
 * exactly one loop period.
 */
export function renderSound(name: SoundName, sampleRate: number): Float32Array<ArrayBuffer> {
  const recipe = SOUND_RECIPES[name];
  const period = Math.round(recipe.duration * sampleRate);
  // It's rendered with room for the reverb tail; in a tone, it's folded afterwards.
  const tail = Math.round(1.2 * sampleRate);
  const dry = new Float32Array(period + tail);
  for (const note of recipe.notes) play(dry, note, recipe.brightness, sampleRate);

  const wet = room(dry, sampleRate);
  const mix = new Float32Array(dry.length);
  for (let n = 0; n < dry.length; n++) {
    mix[n] = (dry[n] ?? 0) + (wet[n] ?? 0) * recipe.room * ROOM_GAIN;
  }
  highPass(mix, sampleRate);
  lowPass(mix, sampleRate);

  const output = new Float32Array(period);
  if (recipe.loop) {
    // What goes past the period is the previous round's tail: it goes to the beginning.
    for (let n = 0; n < mix.length; n++) {
      const i = n % period;
      output[i] = (output[i] ?? 0) + (mix[n] ?? 0);
    }
  } else {
    output.set(mix.subarray(0, period));
    // And it closes in cosine, in case the room had something left.
    const fadeOut = Math.round(0.08 * sampleRate);
    for (let i = 0; i < fadeOut; i++) {
      const n = period - fadeOut + i;
      output[n] = (output[n] ?? 0) * (1 - ramp(i / fadeOut));
    }
  }

  // To its family's volume, without going over the peak.
  let peak = 0;
  for (const m of output) peak = Math.max(peak, Math.abs(m));
  const current = rms(output);
  if (current === 0) return output;
  const gain = Math.min(recipe.volume / current, MAX_PEAK / peak);
  for (let n = 0; n < output.length; n++) output[n] = (output[n] ?? 0) * gain;
  return output;
}
