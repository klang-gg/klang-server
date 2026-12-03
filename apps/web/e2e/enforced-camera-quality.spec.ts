import { execSync } from 'node:child_process';

import {
  expect,
  request as apiRequest,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from './utils/test.js';
import { openDm, createUser, makeFriends, signIn, type TestUser } from './utils/users.js';
import { continuousNoise } from './utils/voice.js';

/**
 * Camera quality, enforced by the server (docs/05, enforced camera
 * quality): in a DM call, whoever forces their camera above their plan gets the warning
 * and, if they carry on, is left without camera and can't turn it on again; a normal camera
 * doesn't.
 *
 * The crack is imitated with `addInitScript`: the camera is a 1920 × 1080 canvas at 60 fps
 * and `setParameters` sets 8 Mbps, 60 fps and `scaleResolutionDownBy = 1` on every layer
 * (what Klangcord does with every sender). The deadline after the warning (45 s) is brought
 * forward by rewriting in Valkey when the warning was given. Our own LiveKit, with the
 * webhooks going to the tests' API.
 */
test.use({
  launchOptions: {
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${continuousNoise()}`,
    ],
  },
  permissions: ['microphone', 'camera'],
});

const VALKEY_DB = process.env['E2E_VALKEY_DB'] ?? '0';

function valkey(command: string): string {
  return execSync(`docker exec klang-valkey valkey-cli -n ${VALKEY_DB} ${command}`, {
    encoding: 'utf8',
  }).trim();
}

/**
 * What the crack does with the camera. With `hideDeclared`, a smarter one that also lies to
 * LiveKit about the size (what the track declares comes from `getSettings()`): that way only
 * whoever watches it gives it away.
 */
async function likeTheCrack(context: BrowserContext, hideDeclared: boolean): Promise<void> {
  await context.addInitScript((hide: boolean) => {
    const getMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      if (!constraints?.video) return getMedia(constraints);
      const canvas = document.createElement('canvas');
      canvas.width = 1920;
      canvas.height = 1080;
      const brush = canvas.getContext('2d');
      let n = 0;
      setInterval(() => {
        if (!brush) return;
        n++;
        brush.fillStyle = `hsl(${String(n % 360)} 60% 40%)`;
        brush.fillRect(0, 0, 1920, 1080);
        brush.fillStyle = '#fff';
        brush.fillRect((n * 23) % 1700, (n * 11) % 900, 220, 160);
        brush.font = '120px sans-serif';
        brush.fillText(String(n), 80, 200);
      }, 16);
      const stream = canvas.captureStream(60);
      if (constraints.audio) {
        for (const track of (await getMedia({ audio: constraints.audio })).getAudioTracks()) {
          stream.addTrack(track);
        }
      }
      return stream;
    };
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

/** Someone's tile in the call panel. */
function tile(page: Page, name: RegExp | string) {
  return page.getByRole('region', { name: 'Llamada' }).getByRole('listitem', { name });
}

/** Ana (free plan) calls Luis by DM and Luis accepts: both in the call. */
async function twoInCall(
  browser: Browser,
  crack: 'none' | 'like-klangcord' | 'lying-to-livekit',
): Promise<{ ana: Page; luis: Page; anaUser: TestUser }> {
  const [ca, cl] = await Promise.all([apiRequest.newContext(), apiRequest.newContext()]);
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  const { channelId } = await openDm(ca, ana, [luis.id]);

  const permissions = { permissions: ['microphone', 'camera'] };
  const anaContext = await browser.newContext(permissions);
  if (crack !== 'none') await likeTheCrack(anaContext, crack === 'lying-to-livekit');
  const anaPage = await anaContext.newPage();
  const luisPage = await (await browser.newContext(permissions)).newPage();
  await signIn(anaPage, ana);
  await signIn(luisPage, luis);
  await anaPage.goto(`/messages/${channelId}`);
  await luisPage.goto(`/messages/${channelId}`);
  await expect(anaPage.getByRole('heading', { level: 1, name: 'Luis' })).toBeVisible();

  await anaPage.getByRole('button', { name: 'Llamar', exact: true }).click();
  await luisPage
    .getByRole('alertdialog', { name: 'Llamada de Ana' })
    .getByRole('button', { name: 'Aceptar', exact: true })
    .click({ timeout: 15_000 });
  for (const page of [anaPage, luisPage]) {
    await expect(tile(page, /^Ana/)).toBeVisible({ timeout: 15_000 });
    await expect(tile(page, /^Luis/)).toBeVisible();
    await expect(page.getByText('Voz conectada')).toBeVisible({ timeout: 15_000 });
  }
  return { ana: anaPage, luis: luisPage, anaUser: ana };
}

/** Ana turns on the camera and Luis sees it: returns Luis's `<video>`. */
async function turnOnAndWatch(ana: Page, luis: Page) {
  await ana.getByRole('button', { name: 'Encender la cámara' }).first().click();
  const video = tile(luis, /^Ana/).locator('video');
  await expect(video).toBeVisible({ timeout: 15_000 });
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 15_000 })
    .toBeGreaterThan(0);
  return video;
}

const WARNING = /Tu cámara se está enviando por encima de lo que permite tu plan \(720p a 30 fps\)/;
const REVOKED = /Se ha apagado tu cámara porque iba por encima de lo que permite tu plan/;
const SUSPENDED = /Aún no puedes encender la cámara/;

/** What these tests leave in Valkey that doesn't expire soon. */
function cleanUp(user: TestUser): void {
  valkey(`del camera:revoked:${user.id} camera:warning:${user.id}`);
}

test("a camera forced to 1080p that lies to LiveKit: whoever watches triggers the warning and the revocation, and it can't be turned on again", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const { ana, luis, anaUser } = await twoInCall(browser, 'lying-to-livekit');
  try {
    const video = await turnOnAndWatch(ana, luis);
    // Luis gets 1080p, even though Ana tells LiveKit it's 720p.
    await expect
      .poll(() => video.evaluate((v: HTMLVideoElement) => v.videoHeight), { timeout: 20_000 })
      .toBeGreaterThan(792);
    // What's declared doesn't give it away: no warning on publishing.
    await ana.waitForTimeout(3_000);
    expect(valkey(`exists camera:warning:${anaUser.id}`)).toBe('0');

    // With one of Luis's averages (every 20 s; in a DM he's the only one watching, and 1080p
    // is clear): warning. The first window may be left half-done.
    await expect(ana.getByRole('alert').filter({ hasText: WARNING })).toBeVisible({
      timeout: 65_000,
    });
    expect(valkey(`exists screen:warning:${anaUser.id}`)).toBe('0');

    // Once the deadline has passed (brought forward), Luis's next average revokes it.
    valkey(`set camera:warning:${anaUser.id} ${String(Date.now() - 60_000)} KEEPTTL`);
    // Two report windows of 20 s (the first may be half-done), with room for a loaded machine.
    await expect(ana.getByRole('alert').filter({ hasText: REVOKED })).toBeVisible({
      timeout: 65_000,
    });
    // LiveKit has unpublished the track: Luis stops seeing it, and Ana has the camera off.
    await expect(video).toHaveCount(0, { timeout: 10_000 });
    await expect(ana.getByRole('button', { name: 'Encender la cámara' }).first()).toBeVisible();
    expect(valkey(`exists camera:revoked:${anaUser.id}`)).toBe('1');

    // Turning it on again isn't allowed, with its reason, and nothing reaches Luis.
    await ana.getByRole('button', { name: 'Encender la cámara' }).first().click();
    await expect(ana.getByRole('alert').filter({ hasText: SUSPENDED })).toBeVisible({
      timeout: 5_000,
    });
    await luis.waitForTimeout(3_000);
    await expect(tile(luis, /^Ana/).locator('video')).toHaveCount(0);

    // A client that ignored it (here, moving its clock forward to skip the web's warning)
    // gets as far as LiveKit, which doesn't let it publish: the room no longer grants it
    // `camera`.
    await ana.evaluate(() => {
      const real = Date.now.bind(Date);
      Date.now = () => real() + 11 * 60_000;
    });
    await ana.getByRole('button', { name: 'Encender la cámara' }).first().click();
    await expect(
      ana.getByRole('alert').filter({ hasText: 'No se ha podido encender la cámara.' }),
    ).toBeVisible({ timeout: 10_000 });
    await luis.waitForTimeout(3_000);
    await expect(tile(luis, /^Ana/).locator('video')).toHaveCount(0);
  } finally {
    cleanUp(anaUser);
  }
});

test("Klangcord's crack on the camera: warning on publishing (what's declared) and, if it carries on, the revocation", async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const { ana, luis, anaUser } = await twoInCall(browser, 'like-klangcord');
  try {
    const video = await turnOnAndWatch(ana, luis);
    // The track declares 1920 × 1080: warning through the webhook, without waiting for any
    // measurement. In amber: nothing has been withdrawn yet (docs/08, the call bar).
    await expect(ana.getByRole('alert').filter({ hasText: WARNING })).toBeVisible({
      timeout: 10_000,
    });
    await expect(ana.getByRole('alert').filter({ hasText: WARNING })).toHaveAttribute(
      'data-tone',
      'warning',
    );
    valkey(`set camera:warning:${anaUser.id} ${String(Date.now() - 60_000)} KEEPTTL`);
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
    await expect(video).toHaveCount(0, { timeout: 10_000 });
    expect(valkey(`exists camera:revoked:${anaUser.id}`)).toBe('1');
  } finally {
    cleanUp(anaUser);
  }
});

test("a normal free-plan camera doesn't get a warning", async ({ browser }) => {
  test.setTimeout(90_000);
  const { ana, luis, anaUser } = await twoInCall(browser, 'none');
  const video = await turnOnAndWatch(ana, luis);
  // More than one of Luis's measurement windows.
  await luis.waitForTimeout(25_000);
  expect(valkey(`exists camera:warning:${anaUser.id}`)).toBe('0');
  await expect(ana.getByRole('alert').filter({ hasText: WARNING })).toHaveCount(0);
  // What reaches Luis fits in 720p.
  const height = await video.evaluate((v: HTMLVideoElement) => v.videoHeight);
  expect(height).toBeLessThanOrEqual(720);
});
