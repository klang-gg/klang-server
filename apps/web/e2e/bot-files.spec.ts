import { request as apiRequest, type APIRequestContext } from '@playwright/test';

import { sql } from './utils/staff.js';
import { expect, test } from './utils/test.js';
import { API, ORIGIN, createUser, signIn } from './utils/users.js';

/**
 * A bot's files as a person sees them (Klang 0.0.27, U7; docs/12, 12.4, "Los ficheros"): a bot
 * sends a message through `/api/v10` as discord.js does (`multipart/form-data`, the files first and
 * `payload_json` last) with a picture, a text file and an embed whose image is
 * `attachment://picture.png`. On the open channel: the picture in place, the text file as a
 * download, and the embed showing the same picture from Klang's attachments CDN.
 */
const PASSWORD = 'a-long-enough-password';
const OFFSET = 1323802873036800000n;
const compat = (id: string): string => (BigInt(id) + OFFSET).toString();

/** A real 1 × 1 PNG (the embed hides an image that doesn't decode). */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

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

test('a bot sends files: the picture in place, the file to download, and the embed’s attachment://', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const ctx = await apiRequest.newContext();
  try {
    const ana = await developer(ctx);
    const as = (method: 'post' | 'get', path: string, data?: unknown) =>
      ctx[method](`${API}${path}`, { headers: { ...ORIGIN, cookie: ana.cookie }, data });
    const server = (await (await as('post', '/api/v1/guilds', { name: 'Ficheros' })).json()) as {
      id: string;
      channels: { id: string; type: string }[];
    };
    const general = server.channels.find((channel) => channel.type === 'text')?.id ?? '';
    const created = (await (
      await as('post', '/api/v1/applications', {
        name: `Archivero ${Math.random().toString(36).slice(2, 6)}`,
      })
    ).json()) as { application: { compatId: string }; token: string };
    // VIEW_CHANNEL, SEND_MESSAGES and ATTACH_FILES, in Discord's bits.
    const installed = await as('post', '/api/v1/oauth2/authorize', {
      clientId: created.application.compatId,
      guildId: server.id,
      permissions: String((1n << 10n) | (1n << 11n) | (1n << 15n)),
      scope: 'bot',
    });
    expect(installed.ok()).toBe(true);

    await signIn(page, ana);
    await page.goto(`/servers/${server.id}/${general}`);
    await expect(page.getByLabel('Escribe un mensaje')).toBeVisible();

    const sent = await ctx.post(`${API}/api/v10/channels/${compat(general)}/messages`, {
      headers: { authorization: `Bot ${created.token}` },
      multipart: {
        'files[0]': { name: 'picture.png', mimeType: 'image/png', buffer: PNG },
        'files[1]': { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') },
        payload_json: JSON.stringify({
          content: 'Here are the files',
          embeds: [{ title: 'The picture', image: { url: 'attachment://picture.png' } }],
        }),
      },
    });
    expect(sent.status()).toBe(200);
    const body = (await sent.json()) as {
      id: string;
      attachments: { filename: string; url: string }[];
    };
    const picture = body.attachments.find((file) => file.filename === 'picture.png')?.url ?? '';
    const messageId = (BigInt(body.id) - OFFSET).toString();
    const message = page.locator(`article[data-message-id="${messageId}"]`);

    await test.step('the picture in place, and the text file as a download', async () => {
      await expect(message).toContainText('Here are the files');
      await expect(message.getByRole('img', { name: 'picture.png' })).toHaveAttribute(
        'src',
        picture,
      );
      await expect(message.getByText('notes.txt')).toBeVisible();
    });

    await test.step('the embed shows the same file, from the attachments CDN', async () => {
      const embed = message.locator('[data-rich-embed]');
      await expect(embed).toContainText('The picture');
      await expect(embed.locator('img').first()).toHaveAttribute('src', picture);
    });
  } finally {
    await ctx.dispose();
  }
});
