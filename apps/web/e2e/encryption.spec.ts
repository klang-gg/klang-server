import {
  expect,
  request as apiRequest,
  test,
  type APIRequestContext,
  type Browser,
  type Page,
} from './utils/test.js';
import {
  API,
  ORIGIN,
  openDm,
  createUser,
  makeFriends,
  signIn,
  type TestUser,
} from './utils/users.js';
import { callApi, continuousNoise } from './utils/voice.js';

/**
 * End-to-end encryption of calls (docs/05): real LiveKit, several browsers and a fake
 * microphone that sounds non-stop.
 *
 * Whether someone "speaks" on another person's page is measured with the energy of the audio
 * their browser has **decoded** (the receiver's `totalAudioEnergy`): if it didn't have the
 * key, the frames wouldn't be decrypted, nothing would reach the decoder and nobody would
 * speak.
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

/** A user without noise suppression: the fake microphone is noise and RNNoise would erase it. */
async function person(
  ctx: APIRequestContext,
  name: string,
  withAccount = false,
): Promise<TestUser> {
  const user = await createUser(ctx, name);
  if (withAccount) {
    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    await ctx.post(`${API}/api/v1/users/@me/claim`, {
      headers: { ...ORIGIN, cookie: user.cookie },
      data: {
        username: `e2e${suffix}`,
        displayName: name,
        email: `e2e${suffix}@ejemplo.com`,
        password: 'una-contraseña-larga',
      },
    });
  }
  await ctx.patch(`${API}/api/v1/users/@me/settings`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: { noiseSuppression: false },
  });
  return user;
}

/** The decryption errors livekit-client logs in the console, with when. */
function decryptionErrors(page: Page): { readonly t: number; readonly text: string }[] {
  const errors: { t: number; text: string }[] = [];
  page.on('console', (message) => {
    const text = message.text();
    if (/MissingKey|InvalidKey|missing key|decrypt/i.test(text)) {
      errors.push({ t: Date.now(), text });
    }
  });
  return errors;
}

async function newPage(browser: Browser, user: TestUser): Promise<Page> {
  const context = await browser.newContext({
    permissions: ['microphone', 'camera', 'clipboard-read', 'clipboard-write'],
  });
  // Whether "Encrypting…" shows up at any point (even for an instant, when someone joins).
  await context.addInitScript(() => {
    const win = window as unknown as { sawEncrypting: boolean };
    win.sawEncrypting = false;
    new MutationObserver(() => {
      if (document.querySelector('[aria-label^="Cifrando"]')) win.sawEncrypting = true;
    }).observe(document, { subtree: true, childList: true, attributes: true });
  });
  // Whatever the CSP blocks (there's only one in the build: the encryption worker has to go
  // through `worker-src`, docs/09).
  await context.addInitScript(() => {
    const violations: string[] = [];
    (window as unknown as { violations: string[] }).violations = violations;
    document.addEventListener('securitypolicyviolation', (event) => {
      violations.push(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
  const page = await context.newPage();
  await signIn(page, user);
  return page;
}

interface DebugData {
  server: { e2ee: boolean } | null;
  encryption: {
    keyIndex: number;
    keyRotations: number;
    peersWithKey: number;
    peersWithoutKey: number;
  } | null;
  joinTimings: Record<string, { startMs: number; endMs: number }> | null;
  media: { outboundVideo: { codec: string } | null } | null;
}

const sawEncrypting = (p: Page) =>
  p.evaluate(() => (window as unknown as { sawEncrypting: boolean }).sawEncrypting);
const cspViolations = (p: Page) =>
  p.evaluate(() => (window as unknown as { violations: string[] }).violations);

/** Opens the "Voice connection" panel (if it isn't open) and copies its debug data. */
async function debugData(p: Page): Promise<DebugData> {
  const panel = p.getByRole('region', { name: 'Conexión de voz' });
  if (!(await panel.isVisible())) await p.getByRole('button', { name: /^Conexión de voz/ }).click();
  await panel.getByRole('button', { name: /^(Copiar datos de depuración|Copiado)$/ }).click();
  return JSON.parse(await p.evaluate(() => navigator.clipboard.readText())) as DebugData;
}

test('a voice channel is end-to-end encrypted; when someone leaves the key changes and they keep hearing each other', async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const [ca, cl, cm] = await Promise.all([
    apiRequest.newContext(),
    apiRequest.newContext(),
    apiRequest.newContext(),
  ]);
  const ana = await person(ca, 'Ana', true);
  const luis = await person(cl, 'Luis');
  const marta = await person(cm, 'Marta');
  const server = await callApi(ca, ana, 'POST', '/api/v1/guilds', { name: 'Cifrado' });
  const general = server.channels[0]?.id ?? '';
  await callApi(ca, ana, 'POST', `/api/v1/guilds/${server.id}/channels`, {
    type: 'voice',
    name: 'Charla',
  });
  const { code } = await callApi(ca, ana, 'POST', `/api/v1/channels/${general}/invites`, {});
  await callApi(cl, luis, 'POST', `/api/v1/invites/${code}`);
  await callApi(cm, marta, 'POST', `/api/v1/invites/${code}`);

  const [anaPage, luisPage, martaPage] = await Promise.all([
    newPage(browser, ana),
    newPage(browser, luis),
    newPage(browser, marta),
  ]);
  const errors = {
    ana: decryptionErrors(anaPage),
    luis: decryptionErrors(luisPage),
  };
  for (const p of [anaPage, luisPage, martaPage]) {
    await p.goto(`/servers/${server.id}/${general}`);
  }
  const inChat = (p: Page) => p.getByRole('list', { name: 'En Charla' }).getByRole('listitem');
  const speaks = (p: Page, name: string) =>
    expect(inChat(p).filter({ hasText: name })).toHaveAttribute('data-speaking', 'yes', {
      timeout: 15_000,
    });
  const join = async (p: Page) => {
    await p.getByRole('button', { name: /^Charla, canal de voz/ }).click();
    await expect(p.getByText('Voz conectada')).toBeVisible({ timeout: 15_000 });
  };

  await test.step('Ana and Luis join: encrypted, with the keys shared and they hear each other', async () => {
    await join(anaPage);
    await join(luisPage);
    // Each one hears (decrypts) the other.
    await speaks(luisPage, 'Ana');
    await speaks(anaPage, 'Luis');

    // The panel says so with `room.isE2EEEnabled`.
    await anaPage.getByRole('button', { name: /^Conexión de voz/ }).click();
    const panel = anaPage.getByRole('region', { name: 'Conexión de voz' });
    await expect(panel.getByText('Cifrado de extremo a extremo.')).toBeVisible({ timeout: 10_000 });
    await expect(panel.getByText('Cifrado en tránsito.')).toBeHidden();
    const data = await debugData(anaPage);
    expect(data.server?.e2ee).toBe(true);
    expect(data.encryption).toMatchObject({ keyIndex: 0, keyRotations: 0, peersWithKey: 1 });
    expect(data.encryption?.peersWithoutKey).toBe(0);
    // Joining records how long preparing the encryption takes, which runs alongside the token.
    expect(data.joinTimings?.['e2ee']).toBeDefined();
    expect(data.joinTimings?.['e2ee']?.startMs ?? 99).toBeLessThan(
      data.joinTimings?.['token']?.endMs ?? 0,
    );

    // Nobody has been "Encrypting…", not even for an instant when joining.
    for (const p of [anaPage, luisPage]) {
      await expect(p.getByLabel(/^Cifrando…/)).toHaveCount(0);
      expect(await sawEncrypting(p)).toBe(false);
    }
  });

  await test.step('Marta joins: she gets both keys and hers reaches them', async () => {
    await join(martaPage);
    await speaks(martaPage, 'Ana');
    await speaks(martaPage, 'Luis');
    await speaks(anaPage, 'Marta');
    await speaks(luisPage, 'Marta');
    // When someone joins the key doesn't change: there's nothing from before they could have.
    expect((await debugData(anaPage)).encryption).toMatchObject({
      keyIndex: 0,
      keyRotations: 0,
      peersWithKey: 2,
    });
  });

  const afterRotation = await test.step('Marta leaves: Ana and Luis change key', async () => {
    await martaPage.getByRole('button', { name: 'Salir de la voz' }).click();
    await expect(inChat(anaPage)).toHaveCount(2);
    for (const p of [anaPage, luisPage]) {
      await expect
        .poll(async () => (await debugData(p)).encryption?.keyRotations, { timeout: 10_000 })
        .toBe(1);
      expect((await debugData(p)).encryption?.keyIndex).toBe(1);
    }
    return Date.now();
  });

  await test.step('and they keep hearing each other with the new key, with no decryption errors', async () => {
    // A few seconds with the new key: if someone didn't have it, the other would stop hearing
    // them.
    await anaPage.waitForTimeout(3_000);
    await speaks(luisPage, 'Ana');
    await speaks(anaPage, 'Luis');
    for (const p of [anaPage, luisPage, martaPage]) {
      expect(await sawEncrypting(p)).toBe(false);
    }
    for (const p of [anaPage, luisPage]) {
      await expect(p.getByLabel(/^Cifrando…/)).toHaveCount(0);
      expect((await debugData(p)).encryption).toMatchObject({
        peersWithKey: 1,
        peersWithoutKey: 0,
      });
    }
    // No decryption error since the key changed.
    expect(errors.ana.filter((e) => e.t > afterRotation)).toEqual([]);
    expect(errors.luis.filter((e) => e.t > afterRotation)).toEqual([]);
    // And the CSP hasn't blocked anything (the encryption worker included).
    for (const p of [anaPage, luisPage, martaPage]) {
      expect(await cspViolations(p)).toEqual([]);
    }
  });

  for (const p of [anaPage, luisPage]) {
    await p.getByRole('button', { name: 'Salir de la voz' }).click();
  }
});

test('if a key can\'t be opened, its row says "Encrypting…" and it\'s asked for again, three times', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const [ca, cl] = await Promise.all([apiRequest.newContext(), apiRequest.newContext()]);
  const ana = await person(ca, 'Ana', true);
  const luis = await person(cl, 'Luis');
  const server = await callApi(ca, ana, 'POST', '/api/v1/guilds', { name: 'Sin clave' });
  const general = server.channels[0]?.id ?? '';
  await callApi(ca, ana, 'POST', `/api/v1/guilds/${server.id}/channels`, {
    type: 'voice',
    name: 'Charla',
  });
  const { code } = await callApi(ca, ana, 'POST', `/api/v1/channels/${general}/invites`, {});
  await callApi(cl, luis, 'POST', `/api/v1/invites/${code}`);

  const anaPage = await newPage(browser, ana);
  const luisContext = await browser.newContext({ permissions: ['microphone'] });
  // In Luis's browser, opening a wrapped key always fails (as if it had been tampered with on
  // the way), and how many arrive is counted. The frames are decrypted by livekit-client's
  // worker, which this doesn't touch.
  await luisContext.addInitScript(() => {
    const win = window as unknown as { keysThatFailToOpen: number };
    win.keysThatFailToOpen = 0;
    const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    crypto.subtle.decrypt = (algorithm, key, data) => {
      const associated = (algorithm as AesGcmParams).additionalData;
      if (associated && new TextDecoder().decode(associated).startsWith('klang.e2ee.v1|')) {
        win.keysThatFailToOpen++;
        return Promise.reject(new DOMException('tampered', 'OperationError'));
      }
      return decrypt(algorithm, key, data);
    };
  });
  const luisPage = await luisContext.newPage();
  await signIn(luisPage, luis);

  for (const p of [anaPage, luisPage]) {
    await p.goto(`/servers/${server.id}/${general}`);
    await p.getByRole('button', { name: /^Charla, canal de voz/ }).click();
    await expect(p.getByText('Voz conectada')).toBeVisible({ timeout: 15_000 });
  }
  const inChat = (p: Page) => p.getByRole('list', { name: 'En Charla' }).getByRole('listitem');

  // Luis doesn't have Ana's key: he doesn't hear her, and her row says so.
  await expect(
    inChat(luisPage)
      .filter({ hasText: 'Ana' })
      .getByLabel(/^Cifrando…/),
  ).toBeVisible({ timeout: 10_000 });
  // Ana does have Luis's: she hears him, and for her nobody is "Encrypting…".
  await expect(inChat(anaPage).filter({ hasText: 'Luis' })).toHaveAttribute(
    'data-speaking',
    'yes',
    {
      timeout: 15_000,
    },
  );
  await expect(anaPage.getByLabel(/^Cifrando…/)).toHaveCount(0);

  // Ana's first key (one or two: each one's greeting, depending on who arrives first) and
  // three more, one for each time Luis asks for it again; and then he asks no more.
  const attempts = () =>
    luisPage.evaluate(
      () => (window as unknown as { keysThatFailToOpen: number }).keysThatFailToOpen,
    );
  await expect.poll(attempts, { timeout: 20_000 }).toBeGreaterThanOrEqual(4);
  const arrived = await attempts();
  await luisPage.waitForTimeout(5_000);
  expect(await attempts()).toBe(arrived);
  expect(arrived).toBeLessThanOrEqual(5);
  await expect(inChat(luisPage).filter({ hasText: 'Ana' })).not.toHaveAttribute(
    'data-speaking',
    'yes',
  );

  for (const p of [anaPage, luisPage]) {
    await p.getByRole('button', { name: 'Salir de la voz' }).click();
  }
});

test('a DM call is encrypted too, with the camera in VP8', async ({ browser, playwright }) => {
  test.setTimeout(90_000);
  const [ca, cl] = await Promise.all([
    playwright.request.newContext(),
    playwright.request.newContext(),
  ]);
  const ana = await person(ca, 'Ana');
  const luis = await person(cl, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  const { channelId } = await openDm(ca, ana, [luis.id]);
  const [anaPage, luisPage] = await Promise.all([newPage(browser, ana), newPage(browser, luis)]);
  await anaPage.goto(`/messages/${channelId}`);
  await luisPage.goto(`/messages/${channelId}`);

  const tile = (p: Page, name: string) =>
    p.getByRole('region', { name: 'Llamada' }).getByRole('listitem', { name, exact: true });

  await anaPage.getByRole('button', { name: 'Llamar', exact: true }).click();
  await luisPage
    .getByRole('alertdialog', { name: 'Llamada de Ana' })
    .getByRole('button', { name: 'Aceptar', exact: true })
    .click();
  await expect(tile(luisPage, 'Ana')).toBeVisible({ timeout: 15_000 });

  // They hear each other: each one decrypts the other's audio.
  await expect(tile(luisPage, 'Ana')).toHaveAttribute('data-speaking', 'yes', {
    timeout: 15_000,
  });
  await expect(tile(anaPage, 'Luis')).toHaveAttribute('data-speaking', 'yes', {
    timeout: 15_000,
  });
  await expect(luisPage.getByText('Cifrando…')).toHaveCount(0);

  await luisPage.getByRole('button', { name: /^Conexión de voz/ }).click();
  await expect(
    luisPage
      .getByRole('region', { name: 'Conexión de voz' })
      .getByText('Cifrado de extremo a extremo.'),
  ).toBeVisible({ timeout: 10_000 });
  expect((await debugData(luisPage)).encryption).toMatchObject({ peersWithKey: 1 });

  // The camera, in VP8 (a single codec everyone decodes: no fallback with encryption), and it
  // reaches Luis with picture.
  await anaPage.getByRole('button', { name: 'Encender la cámara' }).first().click();
  const video = tile(luisPage, 'Ana').locator('video');
  await expect
    .poll(() => video.evaluate((v: HTMLVideoElement) => v.videoWidth), { timeout: 15_000 })
    .toBeGreaterThan(0);
  await expect
    .poll(async () => (await debugData(anaPage)).media?.outboundVideo?.codec ?? null, {
      timeout: 10_000,
      intervals: [1_000],
    })
    .toBe('VP8');
  // The frames Luis decodes move forward: they get decrypted (an encrypted frame isn't
  // decoded).
  const decoded = () =>
    video.evaluate((v: HTMLVideoElement) => v.getVideoPlaybackQuality().totalVideoFrames);
  const before = await decoded();
  await expect.poll(decoded, { timeout: 10_000 }).toBeGreaterThan(before + 10);

  await anaPage.getByRole('button', { name: 'Colgar' }).click();
  await luisPage.getByRole('button', { name: 'Colgar' }).click();
});

test("a browser that can't encrypt doesn't get in, and it's told why", async ({ browser }) => {
  test.setTimeout(60_000);
  const ca = await apiRequest.newContext();
  const ana = await person(ca, 'Ana', true);
  const server = await callApi(ca, ana, 'POST', '/api/v1/guilds', { name: 'Sin cifrado' });
  await callApi(ca, ana, 'POST', `/api/v1/guilds/${server.id}/channels`, {
    type: 'voice',
    name: 'Charla',
  });
  const context = await browser.newContext({ permissions: ['microphone'] });
  // Like a browser without Insertable Streams or `RTCRtpScriptTransform`.
  await context.addInitScript(() => {
    delete (RTCRtpSender.prototype as unknown as { createEncodedStreams?: unknown })
      .createEncodedStreams;
    delete (window as unknown as { RTCRtpScriptTransform?: unknown }).RTCRtpScriptTransform;
  });
  const p = await context.newPage();
  await signIn(p, ana);
  await p.goto(`/servers/${server.id}/${server.channels[0]?.id ?? ''}`);
  await p.getByRole('button', { name: /^Charla, canal de voz/ }).click();
  await expect(p.getByRole('alert')).toContainText('van cifradas de extremo a extremo', {
    timeout: 15_000,
  });
  await expect(p.getByText('Voz conectada')).toBeHidden();
  // And it doesn't stay on the channel's list.
  await expect(p.getByRole('list', { name: 'En Charla' })).toHaveCount(0, { timeout: 10_000 });
});

test('an old tab (without `e2ee`) gets CLIENT_OUTDATED and is offered to reload', async ({
  browser,
}) => {
  test.setTimeout(60_000);
  const ca = await apiRequest.newContext();
  const ana = await person(ca, 'Ana', true);
  const server = await callApi(ca, ana, 'POST', '/api/v1/guilds', { name: 'Vieja' });
  await callApi(ca, ana, 'POST', `/api/v1/guilds/${server.id}/channels`, {
    type: 'voice',
    name: 'Charla',
  });
  const p = await newPage(browser, ana);
  // What a client from before 0.0.16 sent: no body.
  await p.route('**/api/v1/channels/*/voice', (route) => route.continue({ postData: '{}' }));
  await p.goto(`/servers/${server.id}/${server.channels[0]?.id ?? ''}`);
  await p.getByRole('button', { name: /^Charla, canal de voz/ }).click();
  const notice = p.getByRole('alert');
  await expect(notice).toContainText('Hay una versión nueva de Klang', { timeout: 15_000 });
  await expect(notice.getByRole('button', { name: 'Recargar' })).toBeVisible();

  // On reloading (no longer intercepting), it gets in.
  await p.unroute('**/api/v1/channels/*/voice');
  await notice.getByRole('button', { name: 'Recargar' }).click();
  await p.getByRole('button', { name: /^Charla, canal de voz/ }).click();
  await expect(p.getByText('Voz conectada')).toBeVisible({ timeout: 15_000 });
  await p.getByRole('button', { name: 'Salir de la voz' }).click();
});
