import { expect, request as apiRequest, test, type APIRequestContext } from './utils/test.js';
import { API, ORIGIN, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * Names with tags are text (docs/09, translated sentences with names inside). A display
 * name like `<strong style="">a</strong>` used to be parsed by `Trans` as one more tag of
 * the sentence: its `style` string crashed React (error 62) and took the screen down for
 * everyone who saw it, and an `<anchor href>` could become a link. Here two people with
 * such names go through the places that put a name in a sentence: the invite page, the
 * welcome row, "is typing", the inbox and the start of a DM. Each one shows the name as
 * written, and the screen keeps working.
 */
const STYLED = '<strong style="">a</strong>';
const LINKED = '<anchor href="//e.vi">x</anchor>';

async function registered(ctx: APIRequestContext, name: string): Promise<TestUser> {
  const user = await createUser(ctx, name);
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const claim = await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: {
      username: `e2e${suffix}`,
      displayName: name,
      email: `e2e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  expect(claim.ok()).toBe(true);
  const me = (await (
    await ctx.get(`${API}/api/v1/users/@me`, { headers: { cookie: user.cookie } })
  ).json()) as { username: string };
  return { ...user, username: me.username };
}

test('names with tags show as written in every sentence that carries a name', async ({ page }) => {
  test.setTimeout(90_000);
  const anaCtx = await apiRequest.newContext();
  const ana = await registered(anaCtx, 'Ana');
  const created = await anaCtx.post(`${API}/api/v1/guilds`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { name: 'Etiquetas' },
  });
  const server = (await created.json()) as { id: string; systemChannelId: string };
  const channel = server.systemChannelId;
  const invite = async (ctx: APIRequestContext, user: TestUser) =>
    (
      (await (
        await ctx.post(`${API}/api/v1/channels/${channel}/invites`, {
          headers: { ...ORIGIN, cookie: user.cookie },
          data: {},
        })
      ).json()) as { code: string }
    ).code;
  const code = await invite(anaCtx, ana);

  const styledCtx = await apiRequest.newContext();
  const styled = await createUser(styledCtx, STYLED);
  const linkedCtx = await apiRequest.newContext();
  const linked = await createUser(linkedCtx, LINKED);
  const crashed: string[] = [];
  page.on('pageerror', (error) => crashed.push(error.message));

  await test.step('the invite page, without a session', async () => {
    await styledCtx.post(`${API}/api/v1/invites/${code}`, {
      headers: { ...ORIGIN, cookie: styled.cookie },
    });
    const theirs = await invite(styledCtx, styled);
    await page.goto(`/invite/${theirs}`);
    const card = page.getByRole('article', { name: 'Invitación a Etiquetas' });
    await expect(card).toContainText(`${STYLED} te ha invitado a unirte a`);
  });

  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${channel}`);
  await expect(page.getByRole('navigation', { name: 'Canales de Etiquetas' })).toBeVisible();

  await test.step('the welcome rows', async () => {
    await expect(page.locator('[data-welcome]').filter({ hasText: STYLED })).toHaveCount(1);
    await linkedCtx.post(`${API}/api/v1/invites/${code}`, {
      headers: { ...ORIGIN, cookie: linked.cookie },
    });
    await expect(page.locator('[data-welcome]').filter({ hasText: LINKED })).toHaveCount(1);
  });

  await test.step('"is typing"', async () => {
    await styledCtx.post(`${API}/api/v1/channels/${channel}/typing`, {
      headers: { ...ORIGIN, cookie: styled.cookie },
    });
    await expect(page.getByText(`${STYLED} está escribiendo`)).toBeVisible();
  });

  await test.step('the inbox: a friend request', async () => {
    await linkedCtx.post(`${API}/api/v1/users/@me/relationships`, {
      headers: { ...ORIGIN, cookie: linked.cookie },
      data: { username: ana.username },
    });
    await page.getByRole('button', { name: /^Bandeja de entrada/ }).click();
    const inbox = page.getByRole('dialog', { name: 'Bandeja de entrada' });
    await expect(
      inbox.getByRole('listitem').filter({ hasText: `${LINKED} quiere ser tu amigo` }),
    ).toHaveCount(1);
    await page.keyboard.press('Escape');
  });

  await test.step('the start of a DM', async () => {
    const dm = (await (
      await styledCtx.post(`${API}/api/v1/users/@me/channels`, {
        headers: { ...ORIGIN, cookie: styled.cookie },
        data: { recipientIds: [ana.id] },
      })
    ).json()) as { channelId: string };
    await page.goto(`/messages/${dm.channelId}`);
    await expect(
      page.getByText(`Este es el principio de tu conversación con ${STYLED}.`),
    ).toBeVisible();
  });

  // No tag of a name became an element: no link to its address, nothing thrown.
  await expect(page.locator('a[href="//e.vi"]')).toHaveCount(0);
  expect(crashed).toEqual([]);
});
