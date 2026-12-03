import { execSync } from 'node:child_process';

import {
  expect,
  request as apiRequest,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from './utils/test.js';
import { API, ORIGIN, createUser, signIn, type TestUser } from './utils/users.js';
import { callApi, continuousNoise } from './utils/voice.js';

/**
 * Screen share quality, enforced by the server (docs/05): a modified client like Klangcord
 * (which forces the capture to 1080p60 and the encoder to 8 Mbps on a free plan) gets the
 * warning and, if it carries on, is left without screen share; a normal screen share isn't.
 *
 * The crack is imitated with `addInitScript`, as theirs does from the preload: the capture is
 * a 1920 × 1080 canvas at 60 fps and `setParameters` sets 8 Mbps and
 * `scaleResolutionDownBy = 1` on every layer. The deadline after the warning (45 s) is brought
 * forward by rewriting in Valkey when the warning was given.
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

const VALKEY_DB = process.env['E2E_VALKEY_DB'] ?? '0';

function valkey(command: string): string {
  return execSync(`docker exec klang-valkey valkey-cli -n ${VALKEY_DB} ${command}`, {
    encoding: 'utf8',
  }).trim();
}

/**
 * What the crack does with the screen. With `hideDeclared`, a smarter one that also lies to
 * LiveKit about the size (what the track declares comes from `getSettings()`): that way only
 * the viewers give it away.
 */
async function likeTheCrack(context: BrowserContext, hideDeclared: boolean): Promise<void> {
  await context.addInitScript((hide: boolean) => {
    const canvas = document.createElement('canvas');
    canvas.width = 1920;
    canvas.height = 1080;
    const brush = canvas.getContext('2d');
    let n = 0;
    setInterval(() => {
      if (!brush) return;
      n++;
      brush.fillStyle = `hsl(${String(n % 360)} 70% 45%)`;
      brush.fillRect(0, 0, 1920, 1080);
      brush.fillStyle = '#fff';
      brush.fillRect((n * 23) % 1700, (n * 11) % 900, 220, 160);
      brush.font = '120px sans-serif';
      brush.fillText(String(n), 80, 200);
    }, 16);
    navigator.mediaDevices.getDisplayMedia = () => Promise.resolve(canvas.captureStream(60));
    // The originals, through their descriptor: as the crack's preload does, they're called
    // with the `this` of each sender or track.
    const setParams = Object.getOwnPropertyDescriptor(RTCRtpSender.prototype, 'setParameters')
      ?.value as (
      this: RTCRtpSender,
      ...args: Parameters<RTCRtpSender['setParameters']>
    ) => Promise<void>;
    RTCRtpSender.prototype.setParameters = function (params, ...rest) {
      for (const layer of params.encodings) {
        layer.maxBitrate = 8_000_000;
        layer.maxFramerate = 60;
        layer.scaleResolutionDownBy = 1;
      }
      return setParams.call(this, params, ...rest);
    };
    if (hide) {
      const read = Object.getOwnPropertyDescriptor(MediaStreamTrack.prototype, 'getSettings')
        ?.value as (this: MediaStreamTrack) => MediaTrackSettings;
      MediaStreamTrack.prototype.getSettings = function () {
        const settings = read.call(this);
        return this.kind === 'video' && settings.width === 1920
          ? { ...settings, width: 1280, height: 720 }
          : settings;
      };
    }
  }, hideDeclared);
}

/** Ana (with an account, creates the server; free plan) and Luis, both in the voice channel. */
async function twoInVoice(
  browser: Browser,
  crack: 'none' | 'like-klangcord' | 'lying-to-livekit',
): Promise<{ ana: Page; luis: Page; anaUser: TestUser }> {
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
  const server = await callApi(ca, ana, 'POST', '/api/v1/guilds', { name: 'Pantallas' });
  const general = server.channels[0]?.id ?? '';
  await callApi(ca, ana, 'POST', `/api/v1/guilds/${server.id}/channels`, {
    type: 'voice',
    name: 'Charla',
  });
  const { code } = await callApi(ca, ana, 'POST', `/api/v1/channels/${general}/invites`, {});
  await callApi(cb, luis, 'POST', `/api/v1/invites/${code}`);

  const pages: Page[] = [];
  for (const person of [ana, luis]) {
    const context = await browser.newContext({ permissions: ['microphone'] });
    if (person === ana && crack !== 'none') {
      await likeTheCrack(context, crack === 'lying-to-livekit');
    }
    const page = await context.newPage();
    await signIn(page, person);
    await page.goto(`/servers/${server.id}/${general}`);
    await page.getByRole('button', { name: /^Charla, canal de voz/ }).click();
    await expect(page.getByText('Voz conectada')).toBeVisible({ timeout: 15_000 });
    pages.push(page);
  }
  const [anaPage, luisPage] = pages as [Page, Page];
  return { ana: anaPage, luis: luisPage, anaUser: ana };
}

async function shareAndWatch(ana: Page, luis: Page): Promise<void> {
  await ana.getByRole('button', { name: 'Compartir pantalla' }).click();
  await expect(ana.getByRole('button', { name: 'Dejar de compartir pantalla' })).toBeVisible({
    timeout: 10_000,
  });
  await luis.getByRole('button', { name: 'Ver la pantalla de Ana' }).click();
  await expect
    .poll(
      () =>
        luis
          .getByRole('region', { name: 'Pantalla de Ana' })
          .locator('video')
          .evaluate((v: HTMLVideoElement) => v.videoWidth),
      { timeout: 15_000 },
    )
    .toBeGreaterThan(0);
}

const WARNING =
  /Tu pantalla se está compartiendo por encima de lo que permite tu plan \(720p a 30 fps\)/;
const REVOKED =
  /Se ha dejado de compartir tu pantalla porque iba por encima de lo que permite tu plan/;

test("Klangcord's crack: warning on publishing (what's declared); if it carries on, the viewer gets it revoked and it can't be shared again", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const { ana, luis, anaUser } = await twoInVoice(browser, 'like-klangcord');
  await shareAndWatch(ana, luis);

  // What the track declares (1920 × 1080) already exceeds the plan: warning through the
  // webhook, without waiting for any measurement.
  await expect(ana.getByRole('alert').filter({ hasText: WARNING })).toBeVisible({
    timeout: 10_000,
  });
  // In amber: nothing has been withdrawn yet (docs/08, the call bar).
  await expect(ana.getByRole('alert').filter({ hasText: WARNING })).toHaveAttribute(
    'data-tone',
    'warning',
  );

  // Once the deadline has passed (brought forward), Luis's next average (every 20 s; alone
  // with Ana, and 1080p is clear) revokes it.
  valkey(`set screen:warning:${anaUser.id} ${String(Date.now() - 60_000)} KEEPTTL`);
  // Two report windows of 20 s (the first may be half-done), with room for a loaded machine.
  await expect(ana.getByRole('alert').filter({ hasText: REVOKED })).toBeVisible({
    timeout: 65_000,
  });
  // Withdrawn: in red, and the amber one is gone.
  await expect(ana.getByRole('alert').filter({ hasText: REVOKED })).toHaveAttribute(
    'data-tone',
    'error',
  );
  await expect(ana.getByRole('alert').filter({ hasText: WARNING })).toHaveCount(0);
  await expect(ana.getByRole('button', { name: 'Compartir pantalla' })).toBeVisible();
  // Luis stops seeing it: LiveKit has unpublished the track.
  await expect(luis.getByRole('region', { name: 'Pantalla de Ana' })).toHaveCount(0, {
    timeout: 10_000,
  });
  expect(valkey(`exists screen:revoked:${anaUser.id}`)).toBe('1');

  // And sharing again isn't allowed, with its reason.
  await ana.getByRole('button', { name: 'Compartir pantalla' }).click();
  await expect(
    ana.getByRole('alert').filter({ hasText: /Se te retiró la pantalla por pasar de la calidad/ }),
  ).toBeVisible({ timeout: 10_000 });
  await expect(ana.getByRole('button', { name: 'Dejar de compartir pantalla' })).toHaveCount(0);
});

test('a crack that lies to LiveKit about the size: what the viewer measures gives it away', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const { ana, luis, anaUser } = await twoInVoice(browser, 'lying-to-livekit');
  await shareAndWatch(ana, luis);
  // What's declared doesn't give it away: no warning on publishing.
  await ana.waitForTimeout(3_000);
  expect(valkey(`exists screen:warning:${anaUser.id}`)).toBe('0');
  // With one of Luis's averages above (every 20 s): warning. The first window usually stays
  // below, because the tests' software encoder takes a while to raise the fps; locally it
  // took up to ~40 s.
  await expect(ana.getByRole('alert').filter({ hasText: WARNING })).toBeVisible({
    timeout: 65_000,
  });
});

test("a normal free-plan screen share doesn't get a warning", async ({ browser }) => {
  test.setTimeout(90_000);
  const { ana, luis, anaUser } = await twoInVoice(browser, 'none');
  await shareAndWatch(ana, luis);
  // More than one of Luis's measurement windows.
  await luis.waitForTimeout(25_000);
  expect(valkey(`exists screen:warning:${anaUser.id}`)).toBe('0');
  await expect(ana.getByRole('alert').filter({ hasText: WARNING })).toHaveCount(0);
  // What reaches Luis fits in 720p.
  const height = await luis
    .getByRole('region', { name: 'Pantalla de Ana' })
    .locator('video')
    .evaluate((v: HTMLVideoElement) => v.videoHeight);
  expect(height).toBeLessThanOrEqual(720);
});
