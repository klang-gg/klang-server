import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

import { expect, test, type Page } from './utils/test.js';
import { API, ORIGIN, openDm, createUser, makeFriends, signIn } from './utils/users.js';

/**
 * Clicking a reply's quote leads to the original message: if it's loaded, it scrolls to it; if
 * it's old, what's around it is fetched and from there you go back to the present.
 */

/** Whether the message is fully within what's visible of the conversation. */
async function fullyVisible(page: Page, id: string): Promise<boolean> {
  return page.getByRole('log').evaluate((log, messageId) => {
    const row = log.querySelector(`article[data-message-id="${messageId}"]`);
    if (!row) return false;
    const box = row.getBoundingClientRect();
    const frame = log.getBoundingClientRect();
    return box.top >= frame.top && box.bottom <= frame.bottom;
  }, id);
}

test("a reply's quote leads to the original message, whether it's loaded or not", async ({
  page,
  playwright,
}) => {
  test.setTimeout(90_000);
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  const dm = await openDm(ca, ana, [luis.id]);
  execFileSync(
    'pnpm',
    [
      '--filter',
      '@klang/db',
      'run',
      'seed',
      '--',
      '--channel',
      dm.channelId,
      '--guild',
      dm.guildId,
      '--authors',
      `${ana.id},${luis.id}`,
      '--count',
      '400',
    ],
    { cwd: join(process.cwd(), '..', '..'), stdio: 'pipe', shell: true },
  );

  // An old one (outside what loads on entering) and a recent one (inside).
  const headers = { ...ORIGIN, cookie: luis.cookie };
  const history = (await (
    await cl.get(`${API}/api/v1/channels/${dm.channelId}/messages?limit=100`, { headers })
  ).json()) as { id: string }[];
  const old = history[99]?.id ?? '';
  const recent = history[20]?.id ?? '';

  for (const [replyToId, content] of [
    [old, 'Respondo a uno viejo'],
    [recent, 'Respondo a uno de hace poco'],
  ] as const) {
    await cl.post(`${API}/api/v1/channels/${dm.channelId}/messages`, {
      headers,
      data: { content, replyToId },
    });
  }

  await signIn(page, ana);
  await page.goto(`/messages/${dm.channelId}`);
  const newestReply = page.locator('article', { hasText: 'Respondo a uno de hace poco' });
  await expect(newestReply).toBeVisible();

  await test.step('if the original is loaded, it scrolls to it and it flashes', async () => {
    await newestReply.getByRole('button', { name: /Ir al mensaje al que responde/ }).click();
    await expect.poll(() => fullyVisible(page, recent)).toBe(true);
    await expect(page.locator(`article[data-message-id="${recent}"]`)).toHaveClass(/flash/);
    // It was already loaded: nothing is requested. If it's far from the bottom, the button to
    // go back shows up (as when scrolling up by hand), and it leads down without reloading.
    const back = page.getByRole('button', { name: 'Ir a lo más reciente' });
    if (await back.isVisible()) {
      await back.click();
      await expect(newestReply).toBeVisible();
      await expect(back).toBeHidden();
    }
  });

  await test.step("if it's old, what's around it is fetched", async () => {
    // Down again, to the reply to the old one.
    await page.getByRole('log').evaluate((log) => {
      log.scrollTop = log.scrollHeight;
    });
    const reply = page.locator('article', { hasText: 'Respondo a uno viejo' });
    await expect(reply).toContainText('Ver el mensaje original');
    await reply.getByRole('button', { name: /Ir al mensaje al que responde/ }).click();

    await expect.poll(() => fullyVisible(page, old)).toBe(true);
    await expect(page.getByRole('button', { name: 'Ir a lo más reciente' })).toBeVisible();
    // What's far from the present doesn't stick to the bottom: the reply isn't in view.
    await expect(reply).toHaveCount(0);
  });

  await test.step('from there you go back to the present', async () => {
    await page.getByRole('button', { name: 'Ir a lo más reciente' }).click();
    await expect(page.locator('article', { hasText: 'Respondo a uno viejo' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Ir a lo más reciente' })).toBeHidden();
  });

  await test.step('far from the present, sending goes back to the present', async () => {
    const reply = page.locator('article', { hasText: 'Respondo a uno viejo' });
    await reply.getByRole('button', { name: /Ir al mensaje al que responde/ }).click();
    await expect(page.getByRole('button', { name: 'Ir a lo más reciente' })).toBeVisible();
    await page.getByLabel('Escribe un mensaje').fill('Ya lo he visto');
    await page.getByRole('button', { name: 'Enviar' }).click();
    await expect(page.locator('article', { hasText: 'Ya lo he visto' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Ir a lo más reciente' })).toBeHidden();
  });
});

test("a reply's quote shows the mentions by their names, not their ids", async ({
  page,
  playwright,
}) => {
  const ctx = await playwright.request.newContext();
  const ana = await createUser(ctx, 'Ana');
  const headers = { ...ORIGIN, cookie: ana.cookie };
  // Creating a server takes a registered account.
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const claim = await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers,
    data: {
      username: `e2e${suffix}`,
      displayName: 'Ana',
      email: `e2e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  expect(claim.ok()).toBe(true);
  const server = (await (
    await ctx.post(`${API}/api/v1/guilds`, { headers, data: { name: 'Citas' } })
  ).json()) as { id: string; systemChannelId: string };
  const role = (await (
    await ctx.post(`${API}/api/v1/guilds/${server.id}/roles`, {
      headers,
      data: { name: 'Moderación' },
    })
  ).json()) as { id: string };
  const original = (await (
    await ctx.post(`${API}/api/v1/channels/${server.systemChannelId}/messages`, {
      headers,
      data: { content: `<@${ana.id}> avisa a <@&${role.id}> y a <@1>` },
    })
  ).json()) as { id: string };
  await ctx.post(`${API}/api/v1/channels/${server.systemChannelId}/messages`, {
    headers,
    data: { content: 'Hecho', replyToId: original.id },
  });

  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${server.systemChannelId}`);
  const reply = page.locator('article', { hasText: 'Hecho' });
  // Someone it doesn't know reads as the message's pill does: "@alguien".
  await expect(reply.getByRole('button', { name: /Ir al mensaje al que responde/ })).toContainText(
    '@Ana avisa a @Moderación y a @alguien',
  );
});
