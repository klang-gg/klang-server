import {
  expect,
  request as apiRequest,
  test,
  type Browser,
  type Locator,
  type Page,
} from './utils/test.js';
import { API, ORIGIN, createUser, signIn } from './utils/users.js';
import { callApi, continuousNoise } from './utils/voice.js';

/**
 * Voice and screen quality (docs/05): what the "Voice connection" panel says (route, codec and
 * whether it's hardware), the join timings in the debug data and the codec negotiated when
 * sharing: with end-to-end encryption (every call since 0.0.16), always H.264, without a
 * fallback and without switching codec even if it ends up in software.
 */
test.use({
  launchOptions: {
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${continuousNoise()}`,
    ],
  },
  permissions: ['microphone'],
});

/** Ana (with an account, creates the server) and Luis, both in the voice channel. */
async function twoInVoice(
  browser: Browser,
  {
    hardwareH264 = false,
    hardwareAv1 = false,
  }: { hardwareH264?: boolean; hardwareAv1?: boolean } = {},
): Promise<{ ana: Page; luis: Page }> {
  const [ca, cb] = await Promise.all([apiRequest.newContext(), apiRequest.newContext()]);
  const ana = await createUser(ca, 'Ana');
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
  const server = await callApi(ca, ana, 'POST', '/api/v1/guilds', { name: 'Calidad' });
  const general = server.channels[0]?.id ?? '';
  await callApi(ca, ana, 'POST', `/api/v1/guilds/${server.id}/channels`, {
    type: 'voice',
    name: 'Charla',
  });
  const { code } = await callApi(ca, ana, 'POST', `/api/v1/channels/${general}/invites`, {});
  await callApi(cb, luis, 'POST', `/api/v1/invites/${code}`);

  const pages: Page[] = [];
  for (const [person, withHardware, withAv1] of [
    [ana, hardwareH264, hardwareAv1],
    [luis, false, false],
  ] as const) {
    const context = await browser.newContext({
      permissions: ['microphone', 'clipboard-read', 'clipboard-write'],
    });
    if (withHardware) {
      // As if the machine had hardware H.264: the tests' Chromium doesn't, and it'll end up
      // in OpenH264 (software), which is what has to be detected.
      await context.addInitScript(() => {
        const ask = navigator.mediaCapabilities.encodingInfo.bind(navigator.mediaCapabilities);
        navigator.mediaCapabilities.encodingInfo = async (configuration) => {
          const answer = await ask(configuration);
          return configuration.video?.contentType.includes('profile-level-id=42001f')
            ? { ...answer, supported: true, powerEfficient: true }
            : answer;
        };
      });
    }
    if (withAv1) {
      // As if the graphics card encoded AV1 (what Chrome reports with its hardware AV1
      // encoder): the tests' Chromium will do it with libaom, in software.
      await context.addInitScript(() => {
        const ask = navigator.mediaCapabilities.encodingInfo.bind(navigator.mediaCapabilities);
        navigator.mediaCapabilities.encodingInfo = async (configuration) => {
          const answer = await ask(configuration);
          return configuration.video?.contentType.startsWith('video/AV1')
            ? { ...answer, supported: true, powerEfficient: true }
            : answer;
        };
      });
    }
    const page = await context.newPage();
    await signIn(page, person);
    await page.goto(`/servers/${server.id}/${general}`);
    await page.getByRole('button', { name: /^Charla, canal de voz/ }).click();
    await expect(page.getByText('Voz conectada')).toBeVisible({ timeout: 15_000 });
    pages.push(page);
  }
  const [anaPage, luisPage] = pages as [Page, Page];
  return { ana: anaPage, luis: luisPage };
}

/** The "Voice connection" panel, open. */
async function openPanel(page: Page) {
  await page.getByRole('button', { name: /^Conexión de voz/ }).click();
  return page.getByRole('region', { name: 'Conexión de voz' });
}

/** What goes in "Copy debug info". */
async function debugData(page: Page, panel: Locator) {
  await panel.getByRole('button', { name: 'Copiar datos de depuración' }).click();
  await expect(panel.getByRole('button', { name: 'Copiado' })).toBeVisible();
  return JSON.parse(await page.evaluate(() => navigator.clipboard.readText())) as {
    joinTimings: Record<string, { startMs: number; endMs: number }> | null;
    screenShare: { codec: string; hardwareExpected: boolean; mode: string } | null;
    media: {
      outboundAudio: { codec: string; kbps: number | null } | null;
      outboundVideo: {
        codec: string;
        codecParameters: string | null;
        averageQp: number | null;
        scalabilityMode: string | null;
        implementation: string;
        hardware: boolean | null;
      } | null;
      inboundVideo: {
        codec: string;
        reception: {
          fpsDecoded: number | null;
          freezeCount: number | null;
          jitterBufferMsPerFrame: number | null;
          pliCount: number | null;
        } | null;
      } | null;
      route: { candidateType: string; protocol: string } | null;
    } | null;
    watching: { height: number | null; viewer: { width: number; height: number } | null } | null;
  };
}

test("the panel shows the microphone's route and codec, and the data carries the join timings", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const { ana } = await twoInVoice(browser);
  const panel = await openPanel(ana);

  // The route (here, locally, direct UDP) and the microphone, with its codec and what goes out.
  await expect(panel.getByText('UDP directo')).toBeVisible({ timeout: 10_000 });
  await expect(panel.getByText(/^Opus a \d+ kbps$/)).toBeVisible({ timeout: 10_000 });

  const data = await debugData(ana, panel);
  // Each join step, in ms since the click, with the token, the microphone and the connection
  // in parallel: the microphone starts opening before the token arrives.
  const steps = data.joinTimings ?? {};
  for (const step of ['token', 'sdk', 'microphone', 'signal', 'media', 'connected', 'published']) {
    expect(steps[step], step).toBeDefined();
  }
  expect(steps['microphone']?.startMs ?? 99).toBeLessThan(steps['token']?.endMs ?? 0);
  expect(steps['published']?.startMs ?? 0).toBeGreaterThanOrEqual(steps['connected']?.endMs ?? 0);
  expect(data.media?.route).toMatchObject({ candidateType: 'host', protocol: 'udp' });
  expect(data.media?.outboundAudio?.codec).toBe('opus');
});

test('encrypted and without hardware H.264, the screen goes in software H.264 and the panel tells the sharer and the viewer', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const { ana, luis } = await twoInVoice(browser);
  await ana.getByRole('button', { name: 'Compartir pantalla' }).click();
  await expect(ana.getByRole('button', { name: 'Dejar de compartir pantalla' })).toBeVisible({
    timeout: 10_000,
  });
  await luis.getByRole('button', { name: 'Ver la pantalla de Ana' }).click();

  // It used to go in software VP9; encrypted, H.264 (in software: OpenH264), which everyone
  // decodes, because there's no fallback codec.
  const anaPanel = await openPanel(ana);
  await expect(anaPanel.getByText('H.264 por software')).toBeVisible({ timeout: 15_000 });
  await expect(anaPanel.getByText('Cifrado de extremo a extremo.')).toBeVisible();
  const data = await debugData(ana, anaPanel);
  expect(data.screenShare).toMatchObject({ codec: 'h264', hardwareExpected: false });
  expect(data.media?.outboundVideo).toMatchObject({
    codec: 'H264',
    hardware: false,
    codecParameters: expect.stringContaining('packetization-mode=1'),
  });
  // The average QP comes from two consecutive readings: the second one is waited for.
  await expect
    .poll(async () => (await debugData(ana, anaPanel)).media?.outboundVideo?.averageQp, {
      timeout: 15_000,
      intervals: [2_000],
    })
    .toEqual(expect.any(Number));

  const luisPanel = await openPanel(luis);
  await expect(luisPanel.getByText('Pantalla que ves')).toBeVisible({ timeout: 15_000 });
  // How it reaches him: decoded fps, freezes, buffer and PLI, to see the stutters.
  // The fps come from two consecutive readings (one every 3 s): the second one is waited for.
  let luisData = await debugData(luis, luisPanel);
  await expect
    .poll(
      async () => {
        luisData = await debugData(luis, luisPanel);
        return luisData.media?.inboundVideo?.reception?.fpsDecoded ?? null;
      },
      { timeout: 15_000, intervals: [2_000] },
    )
    .toEqual(expect.any(Number));
  // He decodes it: the encrypted H.264 frames are decrypted first (an encrypted one wouldn't
  // decode).
  expect(luisData.media?.inboundVideo?.codec).toBe('H264');
  expect(luisData.media?.inboundVideo?.reception?.fpsDecoded ?? 0).toBeGreaterThan(0);
  expect(luisData.media?.inboundVideo?.reception).toMatchObject({
    freezeCount: expect.any(Number),
    pliCount: expect.any(Number),
  });
  expect(luisData.watching?.viewer?.width).toBeGreaterThan(0);
});

test("encrypted, even if H.264 ends up in OpenH264 (software) it stays on H.264: there's no other codec everyone decodes", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const { ana, luis } = await twoInVoice(browser, { hardwareH264: true });
  await ana.getByRole('button', { name: 'Compartir pantalla' }).click();
  await expect(ana.getByRole('button', { name: 'Dejar de compartir pantalla' })).toBeVisible({
    timeout: 10_000,
  });
  await luis.getByRole('button', { name: 'Ver la pantalla de Ana' }).click();

  // H.264 with the "hardware" profile (which here ends up in OpenH264). Unencrypted, after a
  // few seconds it switched to VP9; encrypted, VP9 would leave whoever can't decode it without
  // a picture (there's no fallback), so it stays.
  const anaPanel = await openPanel(ana);
  await expect(anaPanel.getByText('H.264 por software')).toBeVisible({ timeout: 15_000 });
  const data = await debugData(ana, anaPanel);
  expect(data.screenShare).toMatchObject({ codec: 'h264', hardwareExpected: true });
  expect(data.media?.outboundVideo?.codecParameters).toContain('profile-level-id=42001f');
  // Longer than the two consecutive readings that used to make it switch (every 2 s).
  await ana.waitForTimeout(7_000);
  expect((await debugData(ana, anaPanel)).screenShare).toMatchObject({ codec: 'h264' });
  await expect(anaPanel.getByText('VP9 por software')).toHaveCount(0);
  expect(await ana.evaluate(() => localStorage.getItem('klang:screen:h264-software'))).toBeNull();
  // And Luis sees it, decrypted.
  const viewer = luis.getByRole('region', { name: 'Pantalla de Ana' });
  const decoded = () =>
    viewer
      .locator('video')
      .evaluate((v: HTMLVideoElement) => v.getVideoPlaybackQuality().totalVideoFrames);
  const before = await decoded();
  await expect.poll(decoded, { timeout: 10_000 }).toBeGreaterThan(before + 10);
});

test('encrypted, even if the graphics card does AV1 the screen goes in H.264, without a fallback', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const { ana, luis } = await twoInVoice(browser, { hardwareAv1: true });
  await ana.getByRole('button', { name: 'Compartir pantalla' }).click();
  await expect(ana.getByRole('button', { name: 'Dejar de compartir pantalla' })).toBeVisible({
    timeout: 10_000,
  });
  await luis.getByRole('button', { name: 'Ver la pantalla de Ana' }).click();

  // Unencrypted it started in AV1 with an H.264 fallback; with encryption, livekit-client
  // doesn't publish fallbacks, and AV1 would leave whoever can't decode it without a picture.
  const anaPanel = await openPanel(ana);
  await expect(anaPanel.getByText('H.264 por software')).toBeVisible({ timeout: 15_000 });
  expect((await debugData(ana, anaPanel)).screenShare).toMatchObject({ codec: 'h264' });
  await expect(anaPanel.getByText('AV1 por software')).toHaveCount(0);
  const viewer = luis.getByRole('region', { name: 'Pantalla de Ana' });
  await expect
    .poll(() => viewer.locator('video').evaluate((v: HTMLVideoElement) => v.videoWidth), {
      timeout: 15_000,
    })
    .toBeGreaterThan(0);
  const luisPanel = await openPanel(luis);
  await expect
    .poll(async () => (await debugData(luis, luisPanel)).media?.inboundVideo?.codec, {
      timeout: 15_000,
      intervals: [2_000],
    })
    .toBe('H264');
});
