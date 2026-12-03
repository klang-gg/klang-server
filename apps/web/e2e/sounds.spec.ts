import { expect, test, type Browser, type Page } from './utils/test.js';
import { openDm, createUser, makeFriends, signIn } from './utils/users.js';

/**
 * A call's sounds, in the real app (docs/08, sound): the incoming and outgoing tones play
 * in a loop and stop on declining and on accepting, and starting and stopping a screen share
 * sounds for whoever shares and whoever is with them.
 *
 * Nothing is heard: what's played in Web Audio is recorded. Each sound is recognised by its
 * buffer's duration (synthesis.ts): the incoming one, a 2.8 s loop; the outgoing one, 3.2 s;
 * sharing, 1.5 s; stopping sharing, 1.3 s.
 */
test.use({
  launchOptions: {
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  },
  permissions: ['microphone', 'camera'],
});

interface Played {
  readonly duration: number;
  readonly loop: boolean;
  stopped: boolean;
}

/** Records each source that plays and whether it's stopped. */
async function listenToSounds(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const played: Played[] = [];
    (window as unknown as { __sounds: Played[] }).__sounds = played;
    type Method = (this: AudioBufferSourceNode, ...args: number[]) => void;
    const proto = AudioBufferSourceNode.prototype;
    // Through the descriptor, as in voice.spec: that way it's spied without touching the app.
    const start = Object.getOwnPropertyDescriptor(proto, 'start')?.value as Method;
    const stop = Object.getOwnPropertyDescriptor(AudioScheduledSourceNode.prototype, 'stop')
      ?.value as Method;
    const recorded = new WeakMap<AudioBufferSourceNode, Played>();
    Object.defineProperty(proto, 'start', {
      value: function (this: AudioBufferSourceNode, ...args: number[]) {
        const entry = {
          duration: Math.round((this.buffer?.duration ?? 0) * 10) / 10,
          loop: this.loop,
          stopped: false,
        };
        played.push(entry);
        recorded.set(this, entry);
        start.apply(this, args);
      },
    });
    Object.defineProperty(proto, 'stop', {
      value: function (this: AudioBufferSourceNode, ...args: number[]) {
        const entry = recorded.get(this);
        if (entry) entry.stopped = true;
        stop.apply(this, args);
      },
    });
  });
}

function sounds(page: Page): Promise<Played[]> {
  return page.evaluate(() => (window as unknown as { __sounds: Played[] }).__sounds);
}

/** What's playing now in a loop (a tone), by its duration. */
async function tones(page: Page): Promise<number[]> {
  return (await sounds(page)).filter((t) => t.loop && !t.stopped).map((t) => t.duration);
}

async function countOf(page: Page, duration: number): Promise<number> {
  return (await sounds(page)).filter((t) => !t.loop && t.duration === duration).length;
}

const INCOMING = 3;
const OUTGOING = 3.2;
const SHARE = 1.5;
const STOP_SHARING = 1.3;

async function twoInADm(browser: Browser, ca: Parameters<typeof createUser>[0], cl: typeof ca) {
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  const { channelId } = await openDm(ca, ana, [luis.id]);
  const permissions = { permissions: ['microphone', 'camera'] };
  const anaPage = await (await browser.newContext(permissions)).newPage();
  const luisPage = await (await browser.newContext(permissions)).newPage();
  await listenToSounds(anaPage);
  await listenToSounds(luisPage);
  await signIn(anaPage, ana);
  await signIn(luisPage, luis);
  await anaPage.goto(`/messages/${channelId}`);
  await luisPage.goto('/messages');
  await expect(anaPage.getByRole('heading', { level: 1, name: 'Luis' })).toBeVisible();
  return { anaPage, luisPage };
}

test('the tones play in a loop and stop; screen sharing sounds for both', async ({
  browser,
  playwright,
}) => {
  test.setTimeout(120_000);
  const { anaPage, luisPage } = await twoInADm(
    browser,
    await playwright.request.newContext(),
    await playwright.request.newContext(),
  );
  const alert = luisPage.getByRole('alertdialog', { name: 'Llamada de Ana' });

  await test.step('Ana calls: Luis hears the incoming one, and Ana hears the outgoing one', async () => {
    await anaPage.getByRole('button', { name: 'Llamar', exact: true }).click();
    await expect(alert).toBeVisible({ timeout: 10_000 });
    await expect.poll(() => tones(luisPage), { timeout: 10_000 }).toEqual([INCOMING]);
    await expect.poll(() => tones(anaPage), { timeout: 10_000 }).toEqual([OUTGOING]);
  });

  await test.step('Luis declines: both stop', async () => {
    await alert.getByRole('button', { name: 'Rechazar' }).click();
    await expect.poll(() => tones(luisPage)).toEqual([]);
    await expect.poll(() => tones(anaPage), { timeout: 10_000 }).toEqual([]);
  });

  await test.step('Ana calls again and Luis accepts: they stop again', async () => {
    await anaPage.getByRole('button', { name: 'Volver a llamar' }).click();
    await expect.poll(() => tones(luisPage), { timeout: 10_000 }).toEqual([INCOMING]);
    await expect.poll(() => tones(anaPage), { timeout: 10_000 }).toEqual([OUTGOING]);
    await alert.getByRole('button', { name: 'Aceptar', exact: true }).click();
    await expect.poll(() => tones(luisPage)).toEqual([]);
    await expect.poll(() => tones(anaPage), { timeout: 15_000 }).toEqual([]);
  });

  await test.step('Ana shares her screen: it sounds for both', async () => {
    // Luis must be fully in before sharing.
    await expect(
      luisPage.getByRole('region', { name: 'Llamada' }).getByRole('listitem', { name: /^Ana/ }),
    ).toBeVisible({ timeout: 15_000 });
    await anaPage.getByRole('button', { name: 'Compartir pantalla' }).first().click();
    await expect.poll(() => countOf(anaPage, SHARE), { timeout: 15_000 }).toBe(1);
    await expect.poll(() => countOf(luisPage, SHARE), { timeout: 15_000 }).toBe(1);
  });

  await test.step('and stops sharing: also', async () => {
    await anaPage.getByRole('button', { name: 'Dejar de compartir pantalla' }).first().click();
    await expect.poll(() => countOf(anaPage, STOP_SHARING), { timeout: 15_000 }).toBe(1);
    await expect.poll(() => countOf(luisPage, STOP_SHARING), { timeout: 15_000 }).toBe(1);
  });
});

test('the sound groups are turned off in Settings › Voice, and the search finds them', async ({
  page,
  playwright,
}) => {
  const context = await playwright.request.newContext();
  const me = await createUser(context, 'Marta');
  await signIn(page, me);
  await page.goto('/messages');
  await page.getByRole('button', { name: 'Ajustes' }).click();
  const settings = page.getByRole('dialog', { name: 'Ajustes' });

  await settings.getByRole('combobox', { name: 'Buscar en los ajustes' }).fill('timbre');
  await page.keyboard.press('Enter');
  const callTones = settings.getByRole('switch', { name: 'Tonos de llamada' });
  await expect(callTones).toBeChecked();
  await callTones.click();
  await expect(callTones).not.toBeChecked();

  const screenSounds = settings.getByRole('switch', { name: 'Sonidos de la pantalla' });
  await expect(screenSounds).toBeChecked();
  await screenSounds.click();
  await expect(screenSounds).not.toBeChecked();

  // It's remembered in this browser.
  await page.reload();
  await page.getByRole('button', { name: 'Ajustes' }).click();
  await settings
    .getByRole('combobox', { name: 'Buscar en los ajustes' })
    .fill('sonidos de la pantalla');
  await page.keyboard.press('Enter');
  await expect(settings.getByRole('switch', { name: 'Sonidos de la pantalla' })).not.toBeChecked();
  await expect(settings.getByRole('switch', { name: 'Tonos de llamada' })).not.toBeChecked();
  await expect(settings.getByRole('switch', { name: 'Sonidos de la voz' })).toBeChecked();
});
