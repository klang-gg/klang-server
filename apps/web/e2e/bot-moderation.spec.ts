import { request as apiRequest, type APIRequestContext } from '@playwright/test';

import { sql } from './utils/staff.js';
import { expect, test } from './utils/test.js';
import { API, ORIGIN, createUser, signIn } from './utils/users.js';

/**
 * Moderation through the bots' API (Klang 0.0.25, U19) as a person sees it: a moderation bot
 * deletes two messages in bulk through `/api/v10` and they turn into tombstones on the open
 * channel at once (`MESSAGE_DELETE_BULK`), then bans someone with an audit log reason and the
 * owner finds the ban, with that reason, in Server settings › Bans.
 */
const PASSWORD = 'a-long-enough-password';
const OFFSET = 1323802873036800000n;
const compat = (id: string): string => (BigInt(id) + OFFSET).toString();

/** A registered person on the developers' beta, with the terms accepted. */
async function developer(context: APIRequestContext) {
  const person = await createUser(context, 'Ana');
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  await context.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: person.cookie },
    data: {
      username: `ana${suffix}`,
      displayName: 'Ana',
      email: `ana${suffix}@example.com`,
      password: PASSWORD,
    },
  });
  sql(`insert into bot_developers (user_id) values (${person.id}) on conflict do nothing`);
  const status = (await (
    await context.get(`${API}/api/v1/users/@me/developer`, { headers: { cookie: person.cookie } })
  ).json()) as { termsVersion: string };
  await context.put(`${API}/api/v1/users/@me/developer/terms`, {
    headers: { ...ORIGIN, cookie: person.cookie },
    data: { version: status.termsVersion },
  });
  return person;
}

test('a moderation bot deletes in bulk and bans, and the owner sees both in the app', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const ctx = await apiRequest.newContext();
  const betoCtx = await apiRequest.newContext();
  try {
    const ana = await developer(ctx);
    const beto = await createUser(betoCtx, 'Beto');
    const as = (method: 'post' | 'get', path: string, data?: unknown) =>
      ctx[method](`${API}${path}`, { headers: { ...ORIGIN, cookie: ana.cookie }, data });

    const server = (await (await as('post', '/api/v1/guilds', { name: 'Guardia' })).json()) as {
      id: string;
      channels: { id: string; type: string }[];
    };
    const general = server.channels.find((channel) => channel.type === 'text')?.id ?? '';
    const invite = (await (await as('post', `/api/v1/channels/${general}/invites`, {})).json()) as {
      code: string;
    };
    expect(
      (
        await betoCtx.post(`${API}/api/v1/invites/${invite.code}`, {
          headers: { ...ORIGIN, cookie: beto.cookie },
          data: {},
        })
      ).ok(),
    ).toBe(true);

    const created = (await (
      await as('post', '/api/v1/applications', {
        name: `Guardia ${Math.random().toString(36).slice(2, 6)}`,
      })
    ).json()) as { application: { compatId: string }; token: string };
    // VIEW_CHANNEL, SEND_MESSAGES, BAN_MEMBERS and MANAGE_MESSAGES, in Discord's bits.
    const installed = await as('post', '/api/v1/oauth2/authorize', {
      clientId: created.application.compatId,
      guildId: server.id,
      permissions: String((1n << 10n) | (1n << 11n) | (1n << 2n) | (1n << 13n)),
      scope: 'bot',
    });
    expect(installed.ok()).toBe(true);
    const bot = (method: 'post' | 'put', path: string, data: unknown, reason?: string) =>
      ctx[method](`${API}/api/v10${path}`, {
        headers: {
          authorization: `Bot ${created.token}`,
          'content-type': 'application/json',
          ...(reason === undefined ? {} : { 'x-audit-log-reason': encodeURIComponent(reason) }),
        },
        data,
      });

    const page = await (await browser.newContext()).newPage();
    await signIn(page, ana);
    await page.goto(`/servers/${server.id}/${general}`);

    await test.step('two messages deleted in bulk turn into tombstones at once', async () => {
      const ids: string[] = [];
      for (const content of ['Compra seguidores aquí', 'Oferta solo hoy']) {
        const sent = await betoCtx.post(`${API}/api/v1/channels/${general}/messages`, {
          headers: { ...ORIGIN, cookie: beto.cookie },
          data: { content },
        });
        ids.push(((await sent.json()) as { id: string }).id);
      }
      await expect(page.getByText('Oferta solo hoy')).toBeVisible();

      const deleted = await bot('post', `/channels/${compat(general)}/messages/bulk-delete`, {
        messages: ids.map(compat),
      });
      expect(deleted.status()).toBe(204);
      await expect(page.getByText('Compra seguidores aquí')).toBeHidden();
      await expect(page.getByText('Oferta solo hoy')).toBeHidden();
      await expect(page.getByText('Este mensaje ha sido eliminado')).toHaveCount(2);
    });

    await test.step('the ban, with its reason, in Server settings › Bans', async () => {
      const banned = await bot(
        'put',
        `/guilds/${compat(server.id)}/bans/${compat(beto.id)}`,
        { delete_message_seconds: 0 },
        'Spam de enlaces',
      );
      expect(banned.status()).toBe(204);

      await page.getByRole('button', { name: 'Guardia', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Ajustes del servidor' }).click();
      const settings = page.getByRole('dialog');
      await settings.getByRole('tab', { name: 'Baneos' }).click();
      await expect(settings.getByText('Beto', { exact: true })).toBeVisible();
      await expect(settings.getByText(/Spam de enlaces/)).toBeVisible();
    });
  } finally {
    await ctx.dispose();
    await betoCtx.dispose();
  }
});
