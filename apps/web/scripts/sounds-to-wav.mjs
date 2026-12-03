// Writes each Klang sound to a WAV, with the same code that plays them in the app
// (src/lib/synthesis.ts), to hear them without opening it. The ringtones go with three turns
// of their loop, which is how they really sound.
//
//   node --experimental-strip-types apps/web/scripts/sounds-to-wav.mjs <folder>
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SOUND_RECIPES, renderSound } from '../src/lib/synthesis.ts';

const SAMPLE_RATE = 48_000;
const LOOPS = 3;
const folder = process.argv[2] ?? 'sounds';

/** 16-bit PCM, mono. */
function wav(samples) {
  const data = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    data.writeInt16LE(Math.round(s * 32_767), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

mkdirSync(folder, { recursive: true });
// Besides one per sound, a sampler with all of them in a row and a second between them.
const sampler = [];
for (const [name, recipe] of Object.entries(SOUND_RECIPES)) {
  const once = renderSound(name, SAMPLE_RATE);
  let samples = once;
  if (recipe.loop) {
    samples = new Float32Array(once.length * LOOPS);
    for (let l = 0; l < LOOPS; l++) samples.set(once, l * once.length);
  }
  let peak = 0;
  let sum = 0;
  for (const s of samples) {
    peak = Math.max(peak, Math.abs(s));
    sum += s * s;
  }
  const file = join(folder, `${name}.wav`);
  writeFileSync(file, wav(samples));
  sampler.push(samples, new Float32Array(SAMPLE_RATE));
  console.log(
    `${name.padEnd(18)} ${(samples.length / SAMPLE_RATE).toFixed(2)} s  peak ${(20 * Math.log10(peak)).toFixed(1)} dBFS  rms ${(10 * Math.log10(sum / samples.length)).toFixed(1)} dBFS`,
  );
}

const total = sampler.reduce((sum, chunk) => sum + chunk.length, 0);
const all = new Float32Array(total);
let from = 0;
for (const chunk of sampler) {
  all.set(chunk, from);
  from += chunk.length;
}
writeFileSync(join(folder, '00-sampler.wav'), wav(all));
console.log(`00-sampler         ${(total / SAMPLE_RATE).toFixed(2)} s`);
