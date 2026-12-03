import { expect, test, type Page } from './utils/test.js';
import { API, ORIGIN, createUser, makeFriends, openDm, signIn } from './utils/users.js';

/**
 * What arrives with the window behind hasn't been read (docs/02, read state), as in
 * Discord: with the channel open but a game in front, a mention stays unread (in the bell and
 * in the channel) and is marked when you come back, which is when it's really seen.
 *
 * Playwright doesn't let you take focus away from a page: it's faked, as the app would see it.
 */
async function goToAnotherWindow(page: Page): Promise<void> {
  await page.evaluate(() => {
    document.hasFocus = () => false;
    window.dispatchEvent(new Event('blur'));
  });
}

async function comeBack(page: Page): Promise<void> {
  await page.evaluate(() => {
    document.hasFocus = () => true;
    window.dispatchEvent(new Event('focus'));
  });
}

test('with the window behind, a mention stays unread until coming back', async ({
  page,
  playwright,
}) => {
  test.setTimeout(90_000);
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const claim = await ca.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: {
      username: `e2e${suffix}`,
      displayName: 'Ana',
      email: `e2e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  expect(claim.ok()).toBe(true);
  const luis = await createUser(cl, 'Luis');
  const asAna = { ...ORIGIN, cookie: ana.cookie };
  const asLuis = { ...ORIGIN, cookie: luis.cookie };
  const server = (await (
    await ca.post(`${API}/api/v1/guilds`, { headers: asAna, data: { name: 'Detrás' } })
  ).json()) as { id: string; systemChannelId: string };
  const channel = server.systemChannelId;
  const { code } = (await (
    await ca.post(`${API}/api/v1/channels/${channel}/invites`, { headers: asAna, data: {} })
  ).json()) as { code: string };
  expect((await cl.post(`${API}/api/v1/invites/${code}`, { headers: asLuis })).ok()).toBe(true);

  const anaNotification = async (messageId: string) => {
    const list = (await (
      await ca.get(`${API}/api/v1/users/@me/notifications`, { headers: asAna })
    ).json()) as { messageId: string | null; read: boolean }[];
    return list.find((n) => n.messageId === messageId) ?? null;
  };
  const mention = async (text: string) => {
    const sent = await cl.post(`${API}/api/v1/channels/${channel}/messages`, {
      headers: asLuis,
      data: { content: `<@${ana.id}> ${text}` },
    });
    expect(sent.ok()).toBe(true);
    return ((await sent.json()) as { id: string }).id;
  };

  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${channel}`);
  await expect(page.getByRole('log')).toBeVisible();

  await test.step('with the window in front, the mention is born read', async () => {
    const id = await mention('estás aquí');
    await expect(page.getByRole('log').getByText('estás aquí')).toBeVisible();
    await expect.poll(async () => (await anaNotification(id))?.read).toBe(true);
  });

  await test.step('with the window behind, it stays unread and the bell counts it', async () => {
    await goToAnotherWindow(page);
    const id = await mention('¿sigues ahí?');
    await expect(page.getByRole('log').getByText('¿sigues ahí?')).toBeVisible();
    await expect(page.getByRole('status', { name: '1 notificación nueva' })).toBeVisible();
    // A while later, it's still unread: nothing has marked it underneath.
    await page.waitForTimeout(800);
    expect((await anaNotification(id))?.read).toBe(false);

    await test.step('on coming back, it is marked as read', async () => {
      await comeBack(page);
      await expect.poll(async () => (await anaNotification(id))?.read).toBe(true);
      await expect(page.getByRole('status', { name: '1 notificación nueva' })).toHaveCount(0);
    });
  });
});

test('coming back above the bottom reads nothing until the bottom is reached', async ({
  page,
  playwright,
}) => {
  test.setTimeout(90_000);
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  const { channelId } = await openDm(ca, ana, [luis.id]);
  const send = async (text: string) => {
    const sent = await cl.post(`${API}/api/v1/channels/${channelId}/messages`, {
      headers: { ...ORIGIN, cookie: luis.cookie },
      data: { content: text },
    });
    expect(sent.ok()).toBe(true);
    return ((await sent.json()) as { id: string }).id;
  };
  // Few, long messages (the sending limit goes by messages): together, taller than the window.
  const long = Array.from({ length: 25 }, (_, n) => `línea ${String(n + 1)}`).join('\n');
  for (let i = 1; i <= 4; i += 1) await send(`mensaje ${String(i)}\n${long}`);

  // What this page marks as read in the DM.
  const marked: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'PUT' && request.url().endsWith(`/channels/${channelId}/read-state`)) {
      marked.push((request.postDataJSON() as { messageId: string }).messageId);
    }
  });

  await signIn(page, ana);
  await page.goto(`/messages/${channelId}`);
  const log = page.getByRole('log');
  await expect(log.getByText(/mensaje 4/)).toBeInViewport();

  // Above the bottom, by hand, and then to another window.
  await log.hover();
  for (let i = 0; i < 6; i += 1) await page.mouse.wheel(0, -800);
  await expect(log.getByText(/mensaje 4/)).not.toBeInViewport();
  await goToAnotherWindow(page);
  const late = await send('llegó mientras no mirabas');
  // Its MESSAGE_CREATE, in the list below (virtualized, not painted from up here).
  await page.waitForTimeout(1000);

  await comeBack(page);
  // Back, but what arrived is below, unseen: it isn't marked.
  await page.waitForTimeout(800);
  expect(marked).not.toContain(late);

  // At the bottom, it's seen.
  await log.hover();
  for (let i = 0; i < 12; i += 1) await page.mouse.wheel(0, 800);
  await expect(log.getByText('llegó mientras no mirabas')).toBeInViewport();
  await expect.poll(() => marked.includes(late)).toBe(true);
});
