import { expect, request as apiRequest, test, type APIRequestContext } from './utils/test.js';
import { API, ORIGIN, createUser, signIn, type TestUser } from './utils/users.js';
import { callApi, continuousNoise } from './utils/voice.js';

/**
 * Voice channels' chat (docs/05, text in voice channels): it opens from the row without
 * connecting, arrives live, counts as unread and, in the middle of a call, opens next to the
 * shared screen.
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

/** Ana (registered, owner) and Luis in a server with a voice channel `Charla`. */
async function setUp(): Promise<{
  ca: APIRequestContext;
  ana: TestUser;
  luis: TestUser;
  server: string;
  general: string;
  chat: string;
}> {
  const ca = await apiRequest.newContext();
  const cb = await apiRequest.newContext();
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
  for (const [ctx, person] of [
    [ca, ana],
    [cb, luis],
  ] as const) {
    // The fake microphone is noise: without this, RNNoise would process it for nothing.
    await ctx.patch(`${API}/api/v1/users/@me/settings`, {
      headers: { ...ORIGIN, cookie: person.cookie },
      data: { noiseSuppression: false },
    });
  }

  const created = await callApi(ca, ana, 'POST', '/api/v1/guilds', { name: 'Con chat de voz' });
  const general = created.channels[0]?.id ?? '';
  const chat = await callApi(ca, ana, 'POST', `/api/v1/guilds/${created.id}/channels`, {
    type: 'voice',
    name: 'Charla',
  });
  const { code } = await callApi(ca, ana, 'POST', `/api/v1/channels/${general}/invites`, {});
  await callApi(cb, luis, 'POST', `/api/v1/invites/${code}`);
  return { ca, ana, luis, server: created.id, general, chat: chat.id };
}

test("a voice channel's chat: it opens without connecting, arrives live and counts as unread", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const { ca, ana, luis, server, general, chat } = await setUp();

  const anaPage = await (await browser.newContext()).newPage();
  const luisPage = await (await browser.newContext()).newPage();
  await signIn(anaPage, ana);
  await signIn(luisPage, luis);
  await anaPage.goto(`/servers/${server}/${general}`);
  await luisPage.goto(`/servers/${server}/${general}`);

  const rowOf = (page: typeof anaPage) =>
    page.getByRole('button', { name: /^Charla, canal de voz/ });

  await test.step("Ana opens it with the row's speech bubble, without joining voice", async () => {
    await rowOf(anaPage).hover();
    await anaPage.getByRole('button', { name: 'Abrir el chat de Charla' }).click();
    await expect(anaPage).toHaveURL(new RegExp(`/servers/${server}/${chat}$`));
    await expect(anaPage.getByRole('heading', { level: 1, name: 'Charla' })).toBeVisible();
    await expect(
      anaPage.getByText('Este es el principio del chat de Charla.', { exact: false }),
    ).toBeVisible();
    // Opening the chat doesn't connect: the header offers joining, and there's no voice bar.
    await expect(anaPage.getByRole('button', { name: 'Entrar en la voz' })).toBeVisible();
    await expect(anaPage.getByText('Voz conectada')).toBeHidden();
  });

  await test.step('Luis opens it from the right click and writes; it reaches Ana live', async () => {
    await rowOf(luisPage).click({ button: 'right' });
    await luisPage.getByRole('menuitem', { name: 'Abrir el chat' }).click();
    await expect(luisPage).toHaveURL(new RegExp(`/servers/${server}/${chat}$`));
    await expect(luisPage.getByText('Voz conectada')).toBeHidden();

    const box = luisPage.getByPlaceholder('Escribe en Charla');
    await box.fill('quien se apunta a una partida');
    await box.press('Enter');
    await expect(anaPage.getByText('quien se apunta a una partida')).toBeVisible();
  });

  await test.step("outside the chat, what's new shows as unread and with the mention on the row", async () => {
    await luisPage.goto(`/servers/${server}/${general}`);
    await expect(luisPage.getByRole('heading', { level: 1, name: 'general' })).toBeVisible();
    await expect(rowOf(luisPage)).not.toContainText('Sin leer');

    await callApi(ca, ana, 'POST', `/api/v1/channels/${chat}/messages`, {
      content: `<@${luis.id}> yo me apunto`,
    });
    await expect(rowOf(luisPage)).toContainText('Sin leer');
    await expect(rowOf(luisPage).getByLabel('1 mención')).toBeVisible();
    // In the counters' red, like the rail's, not in violet (docs/08, counters).
    const counterRed = await luisPage.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.backgroundColor = 'var(--counter)';
      document.body.append(probe);
      const color = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return color;
    });
    await expect(rowOf(luisPage).getByLabel('1 mención')).toHaveCSS('background-color', counterRed);
    expect(counterRed).not.toBe('rgba(0, 0, 0, 0)');

    // On opening it, it's read: the mark goes away.
    await rowOf(luisPage).hover();
    await luisPage.getByRole('button', { name: 'Abrir el chat de Charla' }).click();
    await expect(luisPage.getByText('yo me apunto')).toBeVisible();
    await expect(rowOf(luisPage)).not.toContainText('Sin leer');
    await expect(rowOf(luisPage).getByLabel('1 mención')).toBeHidden();
  });

  await test.step('clicking the name is still joining voice', async () => {
    await anaPage.getByRole('button', { name: 'Entrar en la voz' }).click();
    await expect(anaPage.getByText('Voz conectada')).toBeVisible({ timeout: 15_000 });
    // Once in, the header doesn't offer it again.
    await expect(anaPage.getByRole('button', { name: 'Entrar en la voz' })).toBeHidden();
  });
});

test('in the middle of a call, the chat opens next to the shared screen', async ({ browser }) => {
  test.setTimeout(120_000);
  const { ana, luis, server, general, chat } = await setUp();

  const pages = [];
  for (const person of [ana, luis]) {
    const context = await browser.newContext({ permissions: ['microphone'] });
    const page = await context.newPage();
    await signIn(page, person);
    await page.goto(`/servers/${server}/${general}`);
    await page.getByRole('button', { name: /^Charla, canal de voz/ }).click();
    await expect(page.getByText('Voz conectada')).toBeVisible({ timeout: 15_000 });
    pages.push(page);
  }
  const [anaPage, luisPage] = pages as [(typeof pages)[number], (typeof pages)[number]];

  await test.step('Ana shares and Luis sees it large', async () => {
    await anaPage.getByRole('button', { name: 'Compartir pantalla' }).click();
    await expect(anaPage.getByRole('button', { name: 'Dejar de compartir pantalla' })).toBeVisible({
      timeout: 10_000,
    });
    await luisPage.getByRole('button', { name: 'Ver la pantalla de Ana' }).click();
  });

  const viewer = luisPage.getByRole('region', { name: 'Pantalla de Ana' });
  const chatPanel = viewer.getByRole('complementary', { name: 'Chat de Charla' });

  await test.step('Luis opens the chat to the right of the screen and writes', async () => {
    await expect
      .poll(() => viewer.locator('video').evaluate((v: HTMLVideoElement) => v.videoWidth), {
        timeout: 15_000,
      })
      .toBeGreaterThan(0);
    await viewer.getByRole('button', { name: 'Abrir el chat' }).click();
    await expect(chatPanel).toBeVisible();

    // Beside, not on top: the screen stays whole to its left.
    const videoBox = await viewer.locator('video').boundingBox();
    const chatBox = await chatPanel.boundingBox();
    if (!videoBox || !chatBox) throw new Error('No boxes.');
    expect(videoBox.x + videoBox.width).toBeLessThanOrEqual(chatBox.x + 1);
    expect(chatBox.width).toBeGreaterThanOrEqual(300);

    // The page underneath doesn't take what's typed: it goes to the viewer's chat.
    await luisPage.keyboard.type('se ve genial');
    const box = chatPanel.getByPlaceholder('Escribe en Charla');
    await expect(box).toHaveValue('se ve genial');
    await box.press('Enter');
    await expect(chatPanel.getByText('se ve genial')).toBeVisible();
  });

  await test.step("it reaches Ana in the channel's chat", async () => {
    // Without reloading: reloading is leaving voice (and stopping sharing).
    await anaPage.getByRole('button', { name: /^Charla, canal de voz/ }).hover();
    await anaPage.getByRole('button', { name: 'Abrir el chat de Charla' }).click();
    await expect(anaPage).toHaveURL(new RegExp(`/servers/${server}/${chat}$`));
    await expect(anaPage.getByText('se ve genial')).toBeVisible();
    // Still in the call: opening the chat doesn't touch it.
    await expect(anaPage.getByText('Voz conectada')).toBeVisible();
  });

  await test.step('the width is changed with the keyboard, and full screen goes to its page', async () => {
    const edge = chatPanel.getByRole('separator', { name: 'Cambiar el ancho del chat' });
    const before = Number(await edge.getAttribute('aria-valuenow'));
    await edge.focus();
    await luisPage.keyboard.press('ArrowLeft');
    await expect(edge).toHaveAttribute('aria-valuenow', String(before + 32));

    await chatPanel.getByRole('button', { name: 'Abrir el chat a pantalla completa' }).click();
    await expect(luisPage).toHaveURL(new RegExp(`/servers/${server}/${chat}$`));
    // The screen stays in the small window and the chat, on the page.
    await expect(viewer.getByRole('button', { name: 'Ampliar' })).toBeAttached();
    await expect(chatPanel).toBeHidden();
    await expect(luisPage.getByRole('main').getByPlaceholder('Escribe en Charla')).toBeVisible();
  });
});
