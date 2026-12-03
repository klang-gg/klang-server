import type { APIRequestContext } from '@playwright/test';

import { expect, test } from './utils/test.js';
import {
  API,
  ORIGIN,
  createUser,
  makeFriends,
  openDm,
  signIn,
  type TestUser,
} from './utils/users.js';

/**
 * The quick switcher (docs/08, quick switcher): Ctrl+K anywhere, also from the message
 * box, opens it; typing narrows it (without accents, with Discord's prefixes), the arrows
 * choose, Enter takes you there and Escape closes. Only what you can see: a channel hidden
 * from you isn't there.
 */

const VIEW_CHANNEL = '1';

interface Created {
  readonly id: string;
  readonly channels?: readonly { id: string; type: string; name: string }[];
  readonly roles?: readonly { id: string; isEveryone: boolean }[];
  readonly code?: string;
}

async function call(
  ctx: APIRequestContext,
  user: TestUser,
  method: 'POST' | 'PUT',
  path: string,
  data: object = {},
): Promise<Created> {
  const response = await ctx.fetch(`${API}${path}`, {
    method,
    headers: { ...ORIGIN, cookie: user.cookie },
    data,
  });
  expect(response.ok(), `${method} ${path}`).toBe(true);
  return (await response.json().catch(() => ({}))) as Created;
}

/** Only a registered account creates servers. */
async function register(ctx: APIRequestContext, user: TestUser, name: string): Promise<void> {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const response = await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: {
      username: `e2e${suffix}`,
      displayName: name,
      email: `e2e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  expect(response.ok()).toBe(true);
}

test('Ctrl+K takes you anywhere by typing, only to what you can see', async ({
  browser,
  playwright,
}) => {
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const cm = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  await register(ca, ana, 'Ana');
  const luis = await createUser(cl, 'Luis');
  const marta = await createUser(cm, 'Márta Ñúñez');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  await makeFriends({ context: cm, user: marta }, { context: cl, user: luis });
  // A DM with Ana; with Marta, none yet: she's there as a friend.
  await openDm(cl, luis, [ana.id]);

  const server = await call(ca, ana, 'POST', '/api/v1/guilds', { name: 'Club de lectura' });
  const general = server.channels?.find((c) => c.type === 'text')?.id ?? '';
  const everyone = server.roles?.find((r) => r.isEveryone)?.id ?? '';
  const announcements = await call(ca, ana, 'POST', `/api/v1/guilds/${server.id}/channels`, {
    type: 'text',
    name: 'anuncios',
  });
  await call(ca, ana, 'POST', `/api/v1/guilds/${server.id}/channels`, {
    type: 'voice',
    name: 'Sala de estar',
  });
  const hidden = await call(ca, ana, 'POST', `/api/v1/guilds/${server.id}/channels`, {
    type: 'text',
    name: 'secretos',
  });
  await call(ca, ana, 'PUT', `/api/v1/channels/${hidden.id}/permissions/${everyone}`, {
    targetType: 'role',
    allow: '0',
    deny: VIEW_CHANNEL,
  });
  const invite = await call(ca, ana, 'POST', `/api/v1/channels/${general}/invites`);
  await call(cl, luis, 'POST', `/api/v1/invites/${invite.code ?? ''}`);

  const page = await (await browser.newContext()).newPage();
  await signIn(page, luis);
  await page.goto('/messages');
  await expect(page.getByRole('button', { name: 'Tu estado y tu perfil' })).toBeVisible();

  const dialog = page.getByRole('dialog', { name: 'Selector rápido' });
  const field = dialog.getByRole('combobox', { name: 'Adónde quieres ir' });
  const options = dialog.getByRole('option');
  const selected = dialog.locator('[role="option"][aria-selected="true"]');

  await test.step('it opens with the shortcut, with the field focused', async () => {
    await page.keyboard.press('Control+k');
    await expect(dialog).toBeVisible();
    await expect(field).toBeFocused();
    // Empty: your conversation and your server, and not every channel.
    await expect(options.filter({ hasText: 'Ana' })).toBeVisible();
    await expect(dialog.locator('[data-kind="server"]')).toContainText('Club de lectura');
    await expect(options.filter({ hasText: 'anuncios' })).toHaveCount(0);
  });

  await test.step('typing narrows, Enter goes to the first', async () => {
    await field.fill('anun');
    await expect(options.first()).toContainText('anuncios');
    await expect(options.first()).toContainText('Club de lectura');
    await expect(selected).toContainText('anuncios');
    await field.press('Enter');
    await expect(dialog).toBeHidden();
    await expect(page).toHaveURL(new RegExp(`/servers/${server.id}/${announcements.id}$`));
  });

  await test.step('a channel hidden from you is not there', async () => {
    await page.keyboard.press('Control+k');
    await field.fill('secre');
    await expect(options).toHaveCount(0);
    await expect(dialog.getByRole('status')).toHaveText(
      'Nada con «secre». Prueba con otro nombre.',
    );
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });

  await test.step('from the message box too, with a prefix, the arrows and no accents', async () => {
    const box = page.getByLabel('Escribe un mensaje');
    await box.click();
    await box.pressSequentially('hola');
    await page.keyboard.press('Control+k');
    await expect(dialog).toBeVisible();
    // The shortcut didn't type anything in the box.
    await expect(box).toHaveValue('hola');

    await field.fill('#');
    await expect(options).toHaveCount(3);
    await expect(options.filter({ hasText: 'secretos' })).toHaveCount(0);
    await field.press('ArrowDown');
    await expect(selected).toHaveCount(1);
    await field.fill('!');
    await expect(options).toHaveCount(1);
    await expect(options.first()).toContainText('Sala de estar');

    // Marta, without a DM yet, by her name without accents.
    await field.fill('@marta nunez');
    await expect(options).toHaveCount(1);
    await expect(options.first()).toContainText('Márta Ñúñez');
    await field.press('Enter');
    await expect(dialog).toBeHidden();
    await expect(page).toHaveURL(/\/messages\/\d+$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Márta Ñúñez' })).toBeVisible();
  });

  await test.step('it remembers where you have been, and the shortcut also closes it', async () => {
    await page.keyboard.press('Control+k');
    await expect(dialog).toBeVisible();
    // The channel you visited comes before your other conversation, and where you are, last
    // (#general goes first: it has something unread).
    await expect(options.last()).toContainText('Márta Ñúñez');
    const texts = await options.allTextContents();
    const at = (text: string): number => texts.findIndex((row) => row.includes(text));
    expect(at('anuncios')).toBeGreaterThanOrEqual(0);
    expect(at('anuncios')).toBeLessThan(at('Ana'));
    await page.keyboard.press('Control+k');
    await expect(dialog).toBeHidden();
  });

  await test.step('the button of the list opens it too', async () => {
    await page.goto('/messages');
    await page.getByRole('button', { name: 'Ir a un canal o una conversación (Ctrl+K)' }).click();
    await expect(dialog).toBeVisible();
    await dialog.locator('[data-kind="server"]').click();
    await expect(page).toHaveURL(new RegExp(`/servers/${server.id}/\\d+$`));
  });
});
