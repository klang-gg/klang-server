import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import { createUser, signIn, API, ORIGIN } from './utils/users.js';
import { callApi, continuousNoise } from './utils/voice.js';

/**
 * Each person's volume, from 0 to 500 % (docs/05, per-person volume): two browsers,
 * real LiveKit (with the usual end-to-end encryption) and a fake microphone that sounds loud.
 * It's measured on the listener's page, without ears: the audio's path (its `<audio>` or the
 * Web Audio chain) and the level with an `AnalyserNode` before and after the gain.
 */

// White noise with peaks of 0.25 (−12 dBFS; after Opus, ~0.5): at 130 % it doesn't reach the
// limiter's threshold (−3 dBFS) and what was asked for comes out; at 500 % it goes well past it
// and the limiter kicks in.
test.use({
  launchOptions: {
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${continuousNoise(8_192, 'klang-e2e-loud-noise')}`,
    ],
  },
  permissions: ['microphone'],
});

/** What's spied on Web Audio in the listener's page, without touching the app. */
function spyOnWebAudio(): void {
  const spy = { edges: [] as [AudioNode, unknown][], detached: new Set<AudioNode>() };
  (window as unknown as { __spy: typeof spy }).__spy = spy;
  // `connect` and `disconnect` are spied through the prototype, like `start` in voice.spec.ts.
  type Method = (this: AudioNode, ...args: unknown[]) => unknown;
  const connect = Object.getOwnPropertyDescriptor(AudioNode.prototype, 'connect')?.value as Method;
  const disconnect = Object.getOwnPropertyDescriptor(AudioNode.prototype, 'disconnect')
    ?.value as Method;
  Object.defineProperty(AudioNode.prototype, 'connect', {
    value: function (this: AudioNode, ...args: unknown[]) {
      spy.edges.push([this, args[0]]);
      return connect.apply(this, args);
    },
  });
  Object.defineProperty(AudioNode.prototype, 'disconnect', {
    value: function (this: AudioNode, ...args: unknown[]) {
      if (args.length === 0) spy.detached.add(this);
      return disconnect.apply(this, args);
    },
  });
  // Without echo cancellation: both pages run in the same Chrome, and its cancellation (shared
  // by the whole browser) would take what plays in one as echo of the other.
  localStorage.setItem('klang:voice:echo-cancellation', '0');
}

interface AudioPath {
  /** How many `<audio>` of others there are (Luis's voice). */
  readonly elements: number;
  readonly muted: boolean;
  readonly volume: number;
  /** The track's Web Audio chain, if it plays through it. */
  readonly chain: {
    readonly gain: number;
    readonly threshold: number;
    readonly state: string;
    readonly baseLatency: number;
    readonly outputLatency: number;
  } | null;
}

/** Where Luis's voice plays through on Ana's page. */
async function audioPath(page: Page): Promise<AudioPath> {
  return page.evaluate(() => {
    const { __spy: spy } = window as unknown as {
      __spy: { edges: [AudioNode, AudioNode][]; detached: Set<AudioNode> };
    };
    const audios = [...document.querySelectorAll<HTMLAudioElement>('body > audio')];
    const audio = audios[0];
    const track = (audio?.srcObject as MediaStream | null)?.getAudioTracks()[0];
    const source = spy.edges.find(
      ([from]) =>
        from instanceof MediaStreamAudioSourceNode &&
        !spy.detached.has(from) &&
        from.mediaStream.getAudioTracks()[0] === track,
    )?.[0];
    const next = (node: AudioNode | undefined) =>
      spy.edges.find(([from, to]) => from === node && !(to instanceof AnalyserNode))?.[1];
    const gain = next(source) as GainNode | undefined;
    const limiter = next(gain) as DynamicsCompressorNode | undefined;
    const context = source?.context as AudioContext | undefined;
    return {
      elements: audios.length,
      muted: audio?.muted ?? false,
      volume: audio?.volume ?? -1,
      chain:
        source && gain && limiter && context
          ? {
              gain: gain.gain.value,
              threshold: limiter.threshold.value,
              state: context.state,
              baseLatency: context.baseLatency,
              outputLatency: context.outputLatency,
            }
          : null,
    };
  });
}

/**
 * The level (RMS and peak) of Luis's voice before the gain (what arrives, already decrypted)
 * and at the end of the chain (what goes out to the speaker), during `ms`.
 */
async function levels(page: Page, ms = 1_500) {
  return page.evaluate(async (duration) => {
    const { __spy: spy } = window as unknown as {
      __spy: { edges: [AudioNode, AudioNode][]; detached: Set<AudioNode> };
    };
    const audio = document.querySelector<HTMLAudioElement>('body > audio');
    const track = (audio?.srcObject as MediaStream | null)?.getAudioTracks()[0];
    const source = spy.edges.find(
      ([from]) =>
        from instanceof MediaStreamAudioSourceNode &&
        !spy.detached.has(from) &&
        from.mediaStream.getAudioTracks()[0] === track,
    )?.[0];
    if (!source) throw new Error("It doesn't play through Web Audio.");
    const next = (node: AudioNode) =>
      spy.edges.find(([from, to]) => from === node && !(to instanceof AnalyserNode))?.[1];
    // From the source to the last node before the output (the gain, the limiter, the makeup
    // and the safety net): what really goes to the speaker.
    let last: AudioNode = source;
    for (;;) {
      const after = next(last);
      if (!(after instanceof AudioNode) || after instanceof AudioDestinationNode) break;
      last = after;
    }
    const measure = (node: AudioNode) => {
      const analyser = new AnalyserNode(node.context, { fftSize: 2048 });
      node.connect(analyser);
      return analyser;
    };
    const input = measure(source);
    const output = measure(last);
    const tally = { input: { sum: 0, n: 0, peak: 0 }, output: { sum: 0, n: 0, peak: 0 } };
    const block = new Float32Array(2048);
    const read = (analyser: AnalyserNode, c: { sum: number; n: number; peak: number }) => {
      analyser.getFloatTimeDomainData(block);
      for (const m of block) {
        c.sum += m * m;
        c.n++;
        c.peak = Math.max(c.peak, Math.abs(m));
      }
    };
    // Half a second is left for the gain and the limiter to settle.
    await new Promise((r) => setTimeout(r, 500));
    const until = performance.now() + duration;
    while (performance.now() < until) {
      read(input, tally.input);
      read(output, tally.output);
      await new Promise((r) => setTimeout(r, 40));
    }
    input.disconnect();
    output.disconnect();
    const rms = (c: { sum: number; n: number }) => Math.sqrt(c.sum / Math.max(1, c.n));
    return {
      rmsInput: rms(tally.input),
      rmsOutput: rms(tally.output),
      peakInput: tally.input.peak,
      peakOutput: tally.output.peak,
    };
  }, ms);
}

test("someone's volume goes up to 500 % through Web Audio, with a limiter, and back to 100 %", async ({
  browser,
}) => {
  test.setTimeout(120_000);

  const ca = await apiRequest.newContext();
  const cb = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  // Creating a server takes a registered account.
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  await ca.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: {
      username: `e2e${suffix}`,
      displayName: 'Ana',
      email: `e2e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  const luis = await createUser(cb, 'Luis');
  // The fake microphone is noise: without turning off suppression, RNNoise would erase it.
  for (const [ctx, person] of [
    [ca, ana],
    [cb, luis],
  ] as const) {
    await ctx.patch(`${API}/api/v1/users/@me/settings`, {
      headers: { ...ORIGIN, cookie: person.cookie },
      data: { noiseSuppression: false },
    });
  }
  const server = await callApi(ca, ana, 'POST', '/api/v1/guilds', { name: 'Volumen' });
  const general = server.channels[0]?.id ?? '';
  await callApi(ca, ana, 'POST', `/api/v1/guilds/${server.id}/channels`, {
    type: 'voice',
    name: 'Charla',
  });
  const { code } = await callApi(ca, ana, 'POST', `/api/v1/channels/${general}/invites`, {});
  await callApi(cb, luis, 'POST', `/api/v1/invites/${code}`);

  const anaContext = await browser.newContext({
    permissions: ['microphone'],
    // The control's screenshot, sharp.
    deviceScaleFactor: 2,
  });
  await anaContext.addInitScript(spyOnWebAudio);
  const luisContext = await browser.newContext({ permissions: ['microphone'] });
  await luisContext.addInitScript(spyOnWebAudio);
  const anaPage = await anaContext.newPage();
  const luisPage = await luisContext.newPage();
  await signIn(anaPage, ana);
  await signIn(luisPage, luis);
  await anaPage.goto(`/servers/${server.id}/${general}`);
  await luisPage.goto(`/servers/${server.id}/${general}`);

  const inCharla = (page: Page) =>
    page.getByRole('list', { name: 'En Charla' }).getByRole('listitem');
  const luisForAna = inCharla(anaPage).filter({ hasText: 'Luis' });

  await test.step('both join; Ana hears Luis through his <audio>, at 100 %', async () => {
    for (const page of [anaPage, luisPage]) {
      await page.getByRole('button', { name: /^Charla, canal de voz/ }).click();
      await expect(page.getByText('Voz conectada')).toBeVisible({ timeout: 15_000 });
    }
    await expect(luisForAna).toHaveAttribute('data-speaking', 'yes', { timeout: 15_000 });
    await expect
      .poll(() => audioPath(anaPage))
      .toMatchObject({
        elements: 1,
        muted: false,
        volume: 1,
        chain: null,
      });
  });

  const slider = anaPage.getByRole('slider', { name: /Volumen de Luis/ });

  await test.step('at 500 %, it plays through the gain and the limiter keeps it from clipping', async () => {
    await luisForAna.getByRole('button').click({ button: 'right' });
    await expect(slider).toHaveAttribute('max', '500');
    await slider.focus();
    await anaPage.keyboard.press('End');
    await expect(slider).toHaveValue('500');
    await expect(anaPage.getByText('500%')).toBeVisible();
    // The control's screenshot at 500 %, for the report.
    const folder = process.env['E2E_CAPTURAS'];
    if (folder) {
      mkdirSync(folder, { recursive: true });
      // Without focus: so the 100 % mark shows.
      await slider.evaluate((el) => {
        el.blur();
      });
      await anaPage
        .getByRole('menu')
        .screenshot({ path: join(folder, 'volume-500.png'), animations: 'disabled' });
    }

    await expect.poll(async () => (await audioPath(anaPage)).chain?.gain).toBeCloseTo(5, 2);
    const boosted = await audioPath(anaPage);
    // Its `<audio>` keeps playing (Chrome requires it to hand the track to Web Audio), but
    // silenced: otherwise it'd be heard twice.
    expect(boosted).toMatchObject({ muted: true, volume: 0 });
    expect(boosted.chain).toMatchObject({ threshold: -3, state: 'running' });
    console.log('Output context:', JSON.stringify(boosted.chain));

    const level = await levels(anaPage);
    console.log('At 500 %:', JSON.stringify(level));
    // The voice arrives (decrypted: with encryption and no key there'd be no level) and comes
    // out much louder, but without going past full scale: the limiter holds it.
    expect(level.rmsInput).toBeGreaterThan(0.03);
    expect(level.rmsOutput / level.rmsInput).toBeGreaterThan(1.8);
    expect(level.rmsOutput / level.rmsInput).toBeLessThan(5);
    expect(level.peakOutput).toBeLessThan(1);
    // With the menu open, what's underneath is hidden from accessibility: it's closed.
    await anaPage.keyboard.press('Escape');
    // The green ring goes by the receiver's stats, not by the audio: it stays.
    await expect(luisForAna).toHaveAttribute('data-speaking', 'yes');
    await expect(luisForAna.getByText(/Cifrando/)).toHaveCount(0);
  });

  await test.step('at 130 %, below the threshold, exactly what was asked for comes out', async () => {
    await luisForAna.getByRole('button').click({ button: 'right' });
    await slider.fill('130');
    await expect.poll(async () => (await audioPath(anaPage)).chain?.gain).toBeCloseTo(1.3, 2);
    const level = await levels(anaPage);
    console.log('At 130 %:', JSON.stringify(level));
    // The limiter's makeup leaves the gain clean: without the compressor's boost (+1.7 dB,
    // which would give 1.58).
    expect(level.rmsOutput / level.rmsInput).toBeGreaterThan(1.25);
    expect(level.rmsOutput / level.rmsInput).toBeLessThan(1.35);
  });

  await test.step('deafening releases the chain; on coming back, it returns with its 130 %', async () => {
    await anaPage.keyboard.press('Escape');
    await anaPage.getByRole('button', { name: 'Ensordecer', exact: true }).click();
    await expect.poll(async () => (await audioPath(anaPage)).elements).toBe(0);
    expect((await audioPath(anaPage)).chain).toBeNull();
    await anaPage.getByRole('button', { name: 'Volver a oír' }).click();
    await expect.poll(async () => (await audioPath(anaPage)).chain?.gain).toBeCloseTo(1.3, 2);
  });

  await test.step('double click takes it back to 100 %: its <audio> again, as before', async () => {
    await luisForAna.getByRole('button').click({ button: 'right' });
    await slider.dblclick();
    await expect(slider).toHaveValue('100');
    await expect
      .poll(() => audioPath(anaPage))
      .toMatchObject({
        elements: 1,
        muted: false,
        volume: 1,
        chain: null,
      });
  });

  await test.step('at 0 it silences them; dragging near 100, the 100 snaps', async () => {
    await slider.focus();
    await anaPage.keyboard.press('Home');
    await expect(slider).toHaveValue('0');
    await expect.poll(() => audioPath(anaPage)).toMatchObject({ volume: 0, chain: null });
    expect((await audioPath(anaPage)).muted).toBe(false);

    // From 0 to where 108 % would land: it stays at 100.
    const box = await slider.boundingBox();
    if (!box) throw new Error('The slider has no box.');
    const x = (value: number) => box.x + 8 + ((box.width - 16) * value) / 500;
    const y = box.y + box.height / 2;
    await anaPage.mouse.move(x(0), y);
    await anaPage.mouse.down();
    await anaPage.mouse.move(x(108), y, { steps: 10 });
    await anaPage.mouse.up();
    await expect(slider).toHaveValue('100');
    // With the arrows there's no snapping: from 100, one step.
    await anaPage.keyboard.press('ArrowRight');
    await expect(slider).toHaveValue('105');
    await expect.poll(async () => (await audioPath(anaPage)).chain?.gain).toBeCloseTo(1.05, 2);
  });

  await test.step("what's chosen is remembered on reload, also above 100 %", async () => {
    await anaPage.reload();
    await expect(anaPage.getByText('Voz conectada')).toBeVisible({ timeout: 15_000 });
    await expect(inCharla(anaPage)).toHaveCount(2);
    // Ana manages the channels: the list is swapped for the draggable one when its module
    // arrives (server-sidebar.tsx), and a menu opened on the old one would go with it.
    await expect(anaPage.locator('[aria-roledescription="draggable"]').first()).toBeAttached();
    await luisForAna.getByRole('button').click({ button: 'right' });
    await expect(slider).toHaveValue('105');
    await expect(anaPage.getByText('105%')).toBeVisible();
  });
});
