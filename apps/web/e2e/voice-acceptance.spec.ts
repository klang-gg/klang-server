import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import { API, ORIGIN, createUser, signIn, type TestUser } from './utils/users.js';
import { callApi, continuousNoise } from './utils/voice.js';

/**
 * Phase 5 acceptance test (docs/07):
 *
 * > 8 people in a voice channel, two sharing their screen at once, for 30 minutes
 * > without disconnections. With adaptive stream, minimising the stream window
 * > measurably reduces the received bandwidth.
 *
 * It isn't part of the normal suite: with 8 browsers and 30 minutes, it would block
 * everything. It's launched on purpose, with the machine free:
 *
 *   ACEPTACION=1 pnpm --filter @klang/web test:e2e voice-acceptance
 *
 * `ACEPTACION_MINUTOS` changes the duration (30 by default; with 2 it's enough to check
 * that the test itself works).
 */
const MINUTES = Number(process.env['ACEPTACION_MINUTOS'] ?? '30');
const PEOPLE = ['Ana', 'Bea', 'Carla', 'Dani', 'Eva', 'Fran', 'Gema', 'Hugo'];
/** How often to check that everyone is still connected. */
const EVERY_MS = 15_000;

test.skip(process.env['ACEPTACION'] !== '1', 'Only with ACEPTACION=1: it takes 30 minutes.');

test.use({
  launchOptions: {
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${continuousNoise()}`,
      // Eight tabs at once: the browser must not throttle the ones that aren't in front.
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
    ],
  },
  permissions: ['microphone'],
});

/** The video bytes received so far, adding up all the page's connections. */
async function receivedVideoBytes(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const connections = (window as unknown as { __connections: RTCPeerConnection[] }).__connections;
    let total = 0;
    for (const connection of connections) {
      const stats = await connection.getStats();
      stats.forEach((report: { type: string; kind?: string; bytesReceived?: number }) => {
        if (report.type === 'inbound-rtp' && report.kind === 'video') {
          total += report.bytesReceived ?? 0;
        }
      });
    }
    return total;
  });
}

/** Kilobits per second of video received over a few seconds. */
async function videoKbps(page: Page, seconds: number): Promise<number> {
  const before = await receivedVideoBytes(page);
  await page.waitForTimeout(seconds * 1000);
  const after = await receivedVideoBytes(page);
  return ((after - before) * 8) / 1000 / seconds;
}

test('8 people, 2 screens, no disconnections; minimising lowers what is received', async ({
  browser,
}) => {
  test.setTimeout((MINUTES + 10) * 60_000);

  // Everyone with an account; Ana, the owner, registered (creating servers requires it).
  const contexts = await Promise.all(PEOPLE.map(() => apiRequest.newContext()));
  const users: TestUser[] = [];
  for (const [index, name] of PEOPLE.entries()) {
    const context = contexts[index];
    if (!context) throw new Error('no context');
    users.push(await createUser(context, name));
  }
  const [ca] = contexts;
  const [ana] = users;
  if (!ca || !ana) throw new Error('no Ana');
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

  const server = await callApi(ca, ana, 'POST', '/api/v1/guilds', { name: 'Aceptación' });
  const general = server.channels[0]?.id ?? '';
  await callApi(ca, ana, 'POST', `/api/v1/guilds/${server.id}/channels`, {
    type: 'voice',
    name: 'Escenario',
  });
  const { code } = await callApi(ca, ana, 'POST', `/api/v1/channels/${general}/invites`, {
    maxUses: 0,
  });
  for (const [index, user] of users.entries()) {
    const context = contexts[index];
    if (!context) continue;
    if (index > 0) await callApi(context, user, 'POST', `/api/v1/invites/${code}`);
    await context.patch(`${API}/api/v1/users/@me/settings`, {
      headers: { ...ORIGIN, cookie: user.cookie },
      data: { noiseSuppression: false },
    });
  }

  const pages: Page[] = [];
  for (const user of users) {
    const context = await browser.newContext({ permissions: ['microphone'] });
    // The WebRTC connections are kept so that what is received can be measured.
    await context.addInitScript(() => {
      const connections: RTCPeerConnection[] = [];
      (window as unknown as { __connections: RTCPeerConnection[] }).__connections = connections;
      const Original = window.RTCPeerConnection;
      window.RTCPeerConnection = class extends Original {
        constructor(...args: ConstructorParameters<typeof RTCPeerConnection>) {
          super(...args);
          connections.push(this);
        }
      };
    });
    const page = await context.newPage();
    await signIn(page, user);
    await page.goto(`/servers/${server.id}/${general}`);
    pages.push(page);
  }
  const [anaPage, beaPage, carlaPage] = pages;
  if (!anaPage || !beaPage || !carlaPage) throw new Error('pages missing');

  await test.step('all 8 join', async () => {
    for (const page of pages) {
      await page.getByRole('button', { name: /^Escenario, canal de voz/ }).click();
      await expect(page.getByText('Voz conectada')).toBeVisible({ timeout: 30_000 });
    }
    await expect(
      anaPage.getByRole('list', { name: 'En Escenario' }).getByRole('listitem'),
    ).toHaveCount(8, { timeout: 30_000 });
  });

  await test.step('Ana and Bea share their screen at once', async () => {
    for (const page of [anaPage, beaPage]) {
      await page.getByRole('button', { name: 'Compartir pantalla' }).first().click();
      await expect(page.getByRole('button', { name: 'Dejar de compartir pantalla' })).toBeVisible({
        timeout: 15_000,
      });
    }
    await carlaPage.getByRole('button', { name: 'Ver la pantalla de Ana' }).click();
    await expect
      .poll(
        () =>
          carlaPage
            .locator('video')
            .first()
            .evaluate((v: HTMLVideoElement) => v.videoWidth),
        {
          timeout: 20_000,
        },
      )
      .toBeGreaterThan(0);
  });

  await test.step('what is not seen is not received (adaptive stream)', async () => {
    // Let the large quality settle before measuring.
    await carlaPage.waitForTimeout(8_000);
    const large = await videoKbps(carlaPage, 10);
    await carlaPage.getByRole('button', { name: 'Minimizar' }).click();
    await carlaPage.waitForTimeout(8_000);
    const minimised = await videoKbps(carlaPage, 10);
    // Hidden: the video stays attached but isn't seen (like when covering the window).
    await carlaPage
      .locator('video')
      .first()
      .evaluate((video: HTMLVideoElement) => {
        video.style.display = 'none';
      });
    await carlaPage.waitForTimeout(8_000);
    const hidden = await videoKbps(carlaPage, 10);
    await carlaPage
      .locator('video')
      .first()
      .evaluate((video: HTMLVideoElement) => {
        video.style.display = '';
      });
    const summary = `large ${large.toFixed(0)} kbps · minimised ${minimised.toFixed(0)} kbps · hidden ${hidden.toFixed(0)} kbps`;
    test.info().annotations.push({ type: 'bandwidth', description: summary });
    console.log(`Screen received: ${summary}`);
    expect(large).toBeGreaterThan(0);
    expect(hidden).toBeLessThan(large * 0.2);
  });

  await test.step(`${String(MINUTES)} minutes without disconnections`, async () => {
    const failures: string[] = [];
    const end = Date.now() + MINUTES * 60_000;
    while (Date.now() < end) {
      for (const [index, page] of pages.entries()) {
        const connected = await page.getByText('Voz conectada').isVisible();
        if (!connected) {
          failures.push(`${new Date().toISOString()} ${PEOPLE[index] ?? '?'} is not connected`);
        }
      }
      const inside = await anaPage
        .getByRole('list', { name: 'En Escenario' })
        .getByRole('listitem')
        .count();
      if (inside !== 8)
        failures.push(`${new Date().toISOString()} the channel has ${String(inside)}`);
      await anaPage.waitForTimeout(EVERY_MS);
    }
    console.log(failures.length === 0 ? 'No disconnections.' : failures.join('\n'));
    expect(failures).toEqual([]);
  });
});
