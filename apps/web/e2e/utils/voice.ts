/**
 * What the voice tests share: a microphone that sounds non-stop and the API requests with
 * each person's cookie.
 */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { APIRequestContext } from '@playwright/test';

import { API, ORIGIN, type TestUser } from './users.js';

/**
 * Continuous noise as a WAV, to use as a microphone.
 *
 * Chromium's default fake microphone gives a short beep every second, and the SFU doesn't
 * count that as someone speaking (it asks for sustained activity, like a voice). With
 * continuous noise, "who is speaking" can be checked, and also that RNNoise removes it.
 *
 * `amplitude` is the peak, in 16-bit samples. The volume tests (volume.spec.ts) use a
 * louder one, so that at 500 % the limiter has to kick in.
 */
export function continuousNoise(amplitude = 4_000, name = 'klang-e2e-noise'): string {
  const samples = 48_000 * 3;
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    // White noise: it sounds non-stop (the SFU counts it as someone speaking) and it's
    // exactly what RNNoise has to remove. A pure tone won't do: RNNoise lets it through.
    // At about -23 dB: without the filter, well above the SFU's "speaking" threshold
    // (~-35 dB); with RNNoise (~-24 dB less), well below. Without margin, the test
    // depended on the randomness of the noise.
    data.writeInt16LE(Math.round((Math.random() * 2 - 1) * amplitude), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(48_000, 24);
  header.writeUInt32LE(48_000 * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  const path = join(tmpdir(), `${name}.wav`);
  writeFileSync(path, Buffer.concat([header, data]));
  return path;
}

export async function callApi(
  ctx: APIRequestContext,
  user: TestUser,
  method: string,
  path: string,
  data?: object,
) {
  const response = await ctx.fetch(`${API}${path}`, {
    method,
    headers: { ...ORIGIN, cookie: user.cookie },
    ...(data === undefined ? {} : { data }),
  });
  const text = await response.text();
  return (text === '' ? {} : JSON.parse(text)) as {
    id: string;
    code: string;
    channels: { id: string }[];
  };
}
