import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import { API, ORIGIN, WEB, openDm, createUser, makeFriends } from './utils/users.js';

/**
 * Without a session, a private route leads to signing in and, on signing in, you go back to it
 * (lib/redirect.ts). A `redirect` that isn't an app route is ignored.
 */

const PASSWORD = 'una-contraseña-larga';

/** A registered account (with a password), to sign in through the form. */
async function accountWithPassword(): Promise<{
  name: string;
  context: Awaited<ReturnType<typeof apiRequest.newContext>>;
  user: Awaited<ReturnType<typeof createUser>>;
}> {
  const context = await apiRequest.newContext();
  const user = await createUser(context, 'Ana');
  const name = `e2e${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const signUp = await context.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: {
      username: name,
      displayName: 'Ana',
      email: `${name}@ejemplo.com`,
      password: PASSWORD,
    },
  });
  expect(signUp.ok()).toBe(true);
  return { name, context, user: { ...user, username: name } };
}

async function signInWithForm(page: Page, name: string): Promise<void> {
  await page.getByLabel('Usuario o correo').fill(name);
  await page.getByLabel('Contraseña').fill(PASSWORD);
  await page.getByRole('button', { name: 'Entrar', exact: true }).click();
}

test("without a session, private routes lead to signing in and public ones don't", async ({
  page,
}) => {
  await page.goto('/messages');
  await expect(page).toHaveURL(/\/auth\/login\?redirect=%2Fmessages$/);
  await expect(page.getByRole('heading', { name: 'Entrar' })).toBeVisible();

  await page.goto('/servers/123/456');
  await expect(page).toHaveURL(/\/auth\/login\?redirect=%2Fservers%2F123%2F456$/);

  await page.goto('/subscription');
  await expect(page).toHaveURL(/\/auth\/login\?redirect=%2Fsubscription$/);

  await page.goto('/settings/security');
  await expect(page).toHaveURL(/\/auth\/login\?redirect=%2Fsettings%2Fsecurity$/);

  // An old address, in Spanish, too: first to the new one and then to signing in.
  await page.goto('/mensajes');
  await expect(page).toHaveURL(/\/auth\/login\?redirect=%2Fmessages$/);

  // Public ones stay where they are.
  await page.goto('/legal/terms');
  await expect(page).toHaveURL(/\/legal\/terms$/);
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Entrar sin registrarme' })).toBeVisible();

  // The invite is shown without a session, even if it isn't valid (its "Log in", which comes
  // back to it, is tested with a real one in invite-page.spec.ts).
  await page.goto('/invite/abcd2345');
  await expect(page).toHaveURL(/\/invite\/abcd2345$/);
  await expect(
    page.getByRole('heading', { level: 1, name: 'Esta invitación no vale' }),
  ).toBeVisible();
});

test('after signing in, you go back to the conversation that was asked for', async ({ page }) => {
  const ana = await accountWithPassword();
  const cl = await apiRequest.newContext();
  const luis = await createUser(cl, 'Luis');
  await makeFriends({ context: ana.context, user: ana.user }, { context: cl, user: luis });
  const { channelId } = await openDm(cl, luis, [ana.user.id]);

  await page.goto(`/messages/${channelId}`);
  await expect(page).toHaveURL(new RegExp(`/auth/login\\?redirect=%2Fmessages%2F${channelId}$`));

  // And if they go through sign-up before signing in, the destination goes along.
  await page.getByRole('link', { name: 'Crear una' }).click();
  await expect(page).toHaveURL(new RegExp(`/auth/register\\?redirect=%2Fmessages%2F${channelId}$`));
  await page.getByRole('link', { name: 'Entrar', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/auth/login\\?redirect=%2Fmessages%2F${channelId}$`));

  await signInWithForm(page, ana.name);
  await expect(page).toHaveURL(`${WEB}/messages/${channelId}`);
  await expect(page.getByRole('log')).toBeVisible();
});

test("a redirect that leads outside is ignored: you land on the app's home", async ({
  browser,
}) => {
  const ana = await accountWithPassword();
  for (const outside of ['//evil.com', 'https://evil.com', '/\\evil.com']) {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`/auth/login?redirect=${encodeURIComponent(outside)}`);
    // The router removes it from the address as soon as it reads it.
    await expect(page).toHaveURL(`${WEB}/auth/login`);
    await signInWithForm(page, ana.name);
    // Inside, on the app's home, and on our origin.
    await expect(page.getByRole('navigation', { name: 'Servidores' })).toBeVisible();
    await expect(page).toHaveURL(`${WEB}/`);
    await context.close();
  }
});
