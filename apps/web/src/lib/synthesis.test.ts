import { describe, expect, it } from 'vitest';

import { SOUND_RECIPES, renderSound, type SoundName } from './synthesis.js';

const SAMPLE_RATE = 48_000;
const NAMES = Object.keys(SOUND_RECIPES) as SoundName[];

function rmsOf(samples: Float32Array): number {
  let peak = 0;
  for (const m of samples) peak = Math.max(peak, Math.abs(m));
  let sum = 0;
  let count = 0;
  for (const m of samples) {
    if (Math.abs(m) < peak * 0.01) continue;
    sum += m * m;
    count++;
  }
  return Math.sqrt(sum / count);
}

describe('the Klang sounds', () => {
  it.each(NAMES)('%s: without clipping, starts in silence and does not end abruptly', (name) => {
    const samples = renderSound(name, SAMPLE_RATE);
    expect(samples.length).toBe(Math.round(SOUND_RECIPES[name].duration * SAMPLE_RATE));
    let peak = 0;
    for (const m of samples) peak = Math.max(peak, Math.abs(m));
    expect(peak).toBeGreaterThan(0.05);
    expect(peak).toBeLessThanOrEqual(0.9);
    if (SOUND_RECIPES[name].loop) {
      // The loop's seam: the end joins the beginning without a step.
      expect(Math.abs((samples.at(-1) ?? 0) - (samples[0] ?? 0))).toBeLessThan(0.01);
    } else {
      expect(Math.abs(samples[0] ?? 1)).toBeLessThan(0.001);
      expect(Math.abs(samples.at(-1) ?? 1)).toBeLessThan(0.001);
    }
  });

  it('the volume is coherent: all at their RMS, the tones a bit more and muting yourself the least', () => {
    const rms = Object.fromEntries(
      NAMES.map((name) => [name, rmsOf(renderSound(name, SAMPLE_RATE))]),
    ) as Record<SoundName, number>;
    for (const name of NAMES) {
      expect(rms[name]).toBeCloseTo(SOUND_RECIPES[name].volume, 2);
    }
    expect(rms.incomingTone).toBeGreaterThan(rms.join);
    expect(rms.mute).toBeLessThan(rms.join);
    // The push-to-talk ones sound with each press: the quietest of all.
    for (const name of NAMES) {
      if (name === 'talk' || name === 'stopTalking') continue;
      expect(rms.talk).toBeLessThan(rms[name]);
      expect(rms.stopTalking).toBeLessThan(rms[name]);
    }
  });

  it('push to talk is a tap: short, low, and lower on release than on press', () => {
    for (const name of ['talk', 'stopTalking'] as const) {
      expect(SOUND_RECIPES[name].duration).toBeLessThanOrEqual(0.3);
      expect(SOUND_RECIPES[name].notes).toHaveLength(1);
    }
    const [press] = SOUND_RECIPES.talk.notes;
    const [release] = SOUND_RECIPES.stopTalking.notes;
    expect(release?.midi).toBeLessThan(press?.midi ?? 0);
    // Nothing above the D of the fourth octave (294 Hz).
    expect(press?.midi).toBeLessThanOrEqual(62);
  });

  it('they all come from the same motif: only D, F sharp and A', () => {
    // Pitch classes in MIDI: D = 2, F♯ = 6, A = 9.
    for (const name of NAMES) {
      for (const note of SOUND_RECIPES[name].notes) expect([2, 6, 9]).toContain(note.midi % 12);
    }
    // And the incoming tone plays it whole: D, A, F♯ (up a fifth, down to the third).
    const incoming = SOUND_RECIPES.incomingTone.notes.map((note) => note.midi % 12);
    expect(incoming.slice(0, 3)).toEqual([2, 9, 6]);
  });

  it('a message: short, the end of the incoming tone (A, upper D) and not tiring', () => {
    const { message: message, incomingTone: incoming } = SOUND_RECIPES;
    expect(message.duration).toBeLessThan(1);
    expect(message.notes.map((note) => note.midi)).toEqual(
      incoming.notes.slice(-2).map((note) => note.midi),
    );
    const rms = (name: SoundName) => rmsOf(renderSound(name, SAMPLE_RATE));
    expect(rms('message')).toBeLessThan(rms('join'));
    expect(rms('message')).toBeGreaterThan(rms('mute'));
    // The app's tests recognize it by its duration (e2e/message-sound.spec.ts).
    for (const name of NAMES) {
      if (name !== 'message') expect(SOUND_RECIPES[name].duration).not.toBe(message.duration);
    }
  });

  it('is deterministic: what is heard in the app is the same as the WAV', () => {
    expect(renderSound('share', SAMPLE_RATE)).toEqual(renderSound('share', SAMPLE_RATE));
  });
});
