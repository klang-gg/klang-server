import { fromAnyId, toCompatId } from '@klang/shared';

import { proxiedSource, simulateImageProxy } from './utils/image-proxy.js';
import { landscape } from './utils/images.js';
import { expect, request as apiRequest, test } from './utils/test.js';
import { API, ORIGIN, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * Incoming webhooks end to end (docs/02, incoming webhooks; Klang 0.0.23): created in Server
 * settings › Integrations, its URL copied and used by a "service" (a request without a
 * session, Discord's body), and the message, with its webhook label and its rich embed, arriving
 * live in someone else's tab. Regenerating the URL leaves the old one with a 404. And, since
 * 0.0.24, a webhook posting in a thread (`?thread_id=`): unread under its channel for whoever
 * follows it, and live in the thread panel.
 */

async function registered(name: string): Promise<TestUser> {
  const ctx = await apiRequest.newContext();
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
  return { ...user, username: `e2e${suffix}` };
}

test('create a webhook in settings, post to its URL and see the message live; regenerate it', async ({
  page,
  browser,
  context,
}) => {
  test.setTimeout(120_000);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const ana = await registered('Ana');
  const ctx = await apiRequest.newContext();
  const eva = await createUser(ctx, 'Eva');

  const created = await ctx.post(`${API}/api/v1/guilds`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { name: 'Con integraciones' },
  });
  const server = (await created.json()) as {
    id: string;
    channels: { id: string; type: string }[];
  };
  const general = server.channels.find((c) => c.type === 'text')?.id ?? '';
  const invite = (await (
    await ctx.post(`${API}/api/v1/channels/${general}/invites`, {
      headers: { ...ORIGIN, cookie: ana.cookie },
      data: {},
    })
  ).json()) as { code: string };
  expect(
    (
      await ctx.post(`${API}/api/v1/invites/${invite.code}`, {
        headers: { ...ORIGIN, cookie: eva.cookie },
        data: {},
      })
    ).ok(),
  ).toBe(true);

  // Eva has the channel open in her own browser: the message reaches her live.
  const evaPage = await (await browser.newContext()).newPage();
  await signIn(evaPage, eva);
  await evaPage.goto(`/servers/${server.id}/${general}`);
  await expect(evaPage.getByLabel('Escribe un mensaje')).toBeVisible();

  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${general}`);

  const settings = page.getByRole('dialog');
  const copiedUrl = async (): Promise<string> =>
    page.evaluate(() => navigator.clipboard.readText());

  let url = '';
  await test.step('Ana creates a webhook in Server settings › Integrations and copies its URL', async () => {
    await page.getByRole('button', { name: 'Con integraciones', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Ajustes del servidor' }).click();
    await settings.getByRole('tab', { name: 'Integraciones' }).click();
    await expect(settings.getByText('Todavía no hay webhooks.', { exact: false })).toBeVisible();
    await expect(settings.locator('[data-webhook-count]')).toHaveText('0 / 50');

    // A name that passes for the team isn't allowed.
    await settings.getByLabel('Nombre', { exact: true }).fill('Klang');
    await settings.getByLabel('Nombre', { exact: true }).blur();
    await expect(
      settings.getByText('El nombre de un webhook no puede contener «Klang».'),
    ).toBeVisible();
    await expect(settings.getByRole('button', { name: 'Crear webhook' })).toBeDisabled();

    await settings.getByLabel('Nombre', { exact: true }).fill('GitHub');
    await settings.getByRole('button', { name: 'Crear webhook' }).click();
    const row = settings.locator('[data-webhook]');
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('GitHub');
    await expect(row).toContainText('Creado por Ana');
    await expect(settings.locator('[data-webhook-count]')).toHaveText('1 / 50');

    await row.getByRole('button', { name: 'Copiar URL' }).click();
    await expect(page.getByText('URL del webhook copiada')).toBeVisible();
    url = await copiedUrl();
    expect(url).toMatch(/\/api\/webhooks\/\d+\/[A-Za-z0-9_-]{64}$/);
  });

  await test.step('a service posts to it, and Eva sees the message with its label and embed', async () => {
    const service = await apiRequest.newContext();
    const posted = await service.post(`${url}?wait=true`, {
      headers: { 'content-type': 'application/json' },
      data: {
        content: 'Despliegue terminado',
        embeds: [
          {
            title: 'api 0.0.23',
            url: 'https://ci.example.com/runs/42',
            description: 'Todo **verde** en [la ejecución](https://ci.example.com/runs/42)',
            color: 0x2ecc71,
            fields: [
              { name: 'Entorno', value: 'producción', inline: true },
              { name: 'Duración', value: '3 min', inline: true },
            ],
            footer: { text: 'main' },
          },
        ],
      },
    });
    expect(posted.status()).toBe(200);
    const message = (await posted.json()) as { id: string; webhook_id: string };

    // The webhook gives the compatible id since 0.0.25; the app paints the internal one.
    const row = evaPage.locator(
      `article[data-message-id="${String(fromAnyId(BigInt(message.id)))}"]`,
    );
    await expect(row).toBeVisible();
    await expect(row).toContainText('Despliegue terminado');
    await expect(row.getByText('GitHub', { exact: true })).toBeVisible();
    await expect(row.locator('[data-webhook-label]')).toHaveText('Webhook');
    // No profile: the name isn't a button.
    await expect(row.getByRole('button', { name: 'GitHub' })).toHaveCount(0);

    const embed = row.locator('[data-rich-embed]');
    await expect(embed).toBeVisible();
    await expect(embed.getByRole('link', { name: 'api 0.0.23' })).toHaveAttribute(
      'href',
      'https://ci.example.com/runs/42',
    );
    await expect(embed.getByRole('link', { name: 'la ejecución' })).toBeVisible();
    await expect(embed.locator('strong')).toHaveText('verde');
    await expect(embed.locator('[data-embed-field="inline"]')).toHaveCount(2);
    await expect(embed).toContainText('main');
  });

  await test.step('regenerating the URL: the old one gives a 404 and the new one works', async () => {
    await settings.getByRole('button', { name: 'Editar GitHub' }).click();
    await page.getByRole('button', { name: 'Regenerar URL' }).click();
    await page
      .getByRole('dialog', { name: '¿Regenerar la URL?' })
      .getByRole('button', {
        name: 'Regenerar URL',
      })
      .click();
    await expect(page.getByText('URL nueva lista. Cópiala en tus servicios.')).toBeVisible();

    const service = await apiRequest.newContext();
    const old = await service.post(url, {
      headers: { 'content-type': 'application/json' },
      data: { content: 'con la URL vieja' },
    });
    expect(old.status()).toBe(404);

    await page
      .getByRole('dialog', { name: 'Editar webhook' })
      .getByRole('button', {
        name: 'Copiar URL',
      })
      .click();
    const fresh = await copiedUrl();
    expect(fresh).not.toBe(url);
    const ok = await service.post(fresh, {
      headers: { 'content-type': 'application/json' },
      data: { content: 'con la URL nueva' },
    });
    expect(ok.status()).toBe(204);
    await expect(evaPage.getByText('con la URL nueva')).toBeVisible();
  });
});

test('a webhook posts in a thread with ?thread_id=: unread under its channel, and in the thread panel live', async ({
  page,
  context,
}) => {
  test.setTimeout(120_000);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const ana = await registered('Ana');
  const ctx = await apiRequest.newContext();
  const eva = await createUser(ctx, 'Eva');
  const asAna = { headers: { ...ORIGIN, cookie: ana.cookie } };

  const server = (await (
    await ctx.post(`${API}/api/v1/guilds`, { ...asAna, data: { name: 'Con hilos' } })
  ).json()) as { id: string; channels: { id: string; type: string }[] };
  const general = server.channels.find((c) => c.type === 'text')?.id ?? '';
  const invite = (await (
    await ctx.post(`${API}/api/v1/channels/${general}/invites`, { ...asAna, data: {} })
  ).json()) as { code: string };
  expect(
    (
      await ctx.post(`${API}/api/v1/invites/${invite.code}`, {
        headers: { ...ORIGIN, cookie: eva.cookie },
        data: {},
      })
    ).ok(),
  ).toBe(true);
  const webhook = (await (
    await ctx.post(`${API}/api/v1/channels/${general}/webhooks`, {
      ...asAna,
      data: { name: 'CI' },
    })
  ).json()) as { url: string };
  const thread = (await (
    await ctx.post(`${API}/api/v1/channels/${general}/threads`, {
      ...asAna,
      data: { name: 'Despliegues' },
    })
  ).json()) as { id: string };
  // Someone already wrote in it, and Eva follows it: it shows under its channel.
  expect(
    (
      await ctx.post(`${API}/api/v1/channels/${thread.id}/messages`, {
        ...asAna,
        data: { content: 'Aquí van los despliegues' },
      })
    ).status(),
  ).toBe(201);
  expect(
    (
      await ctx.put(`${API}/api/v1/channels/${thread.id}/members/@me`, {
        headers: { ...ORIGIN, cookie: eva.cookie },
      })
    ).status(),
  ).toBe(204);

  await signIn(page, eva);
  await page.goto(`/servers/${server.id}/${general}`);
  await expect(page.getByLabel('Escribe un mensaje')).toBeVisible();
  const row = page.getByRole('link', { name: 'Hilo Despliegues' });
  await expect(row).toBeVisible();
  // Eva opens it (so it's read) and closes it.
  await row.click();
  const panel = page.getByRole('complementary', { name: 'Hilo Despliegues' });
  await expect(
    panel.locator('article').filter({ hasText: 'Aquí van los despliegues' }),
  ).toBeVisible();
  await panel.getByRole('button', { name: 'Cerrar hilo' }).click();
  await expect(panel).toBeHidden();
  await expect(row.getByText('Sin leer')).toHaveCount(0, { timeout: 10_000 });

  const service = await apiRequest.newContext();
  await test.step('a service posts in the thread: Eva sees it unread under its channel', async () => {
    const posted = await service.post(`${webhook.url}?thread_id=${thread.id}`, {
      headers: { 'content-type': 'application/json' },
      data: { content: 'Desplegado en staging' },
    });
    expect(posted.status()).toBe(204);
    await expect(row.getByText('Sin leer')).toBeAttached({ timeout: 10_000 });
    // The channel doesn't get it: it's the thread's.
    await expect(
      page.getByRole('log').first().locator('article').filter({ hasText: 'Desplegado en staging' }),
    ).toHaveCount(0);
  });

  await test.step('in the thread panel, with its webhook label; the next one arrives live', async () => {
    await row.click();
    const first = panel.locator('article').filter({ hasText: 'Desplegado en staging' });
    await expect(first).toBeVisible();
    await expect(first.getByText('CI', { exact: true })).toBeVisible();
    await expect(first.locator('[data-webhook-label]')).toHaveText('Webhook');
    await expect(row.getByText('Sin leer')).toHaveCount(0, { timeout: 10_000 });

    const posted = await service.post(`${webhook.url}?wait=true&thread_id=${thread.id}`, {
      headers: { 'content-type': 'application/json' },
      data: { content: 'Desplegado en producción' },
    });
    expect(posted.status()).toBe(200);
    const message = (await posted.json()) as { id: string; channel_id: string };
    // Since 0.0.25 the webhook routes give out the compatible ids (docs/12, 11.1); the app's
    // are the internal ones.
    expect(message.channel_id).toBe(toCompatId(BigInt(thread.id)).toString());
    const messageId = String(fromAnyId(BigInt(message.id)));
    await expect(panel.locator(`article[data-message-id="${messageId}"]`)).toContainText(
      'Desplegado en producción',
    );
  });

  await test.step('anyone copies the thread’s ID from its options, for thread_id', async () => {
    await panel.getByRole('button', { name: 'Opciones del hilo' }).click();
    // Eva can't rename, lock or delete it: only the ID.
    await expect(page.getByRole('menuitem')).toHaveCount(1);
    await page.getByRole('menuitem', { name: 'Copiar ID del hilo' }).click();
    await expect(page.getByText('ID copiado')).toBeVisible();
    // The compatible id since 0.0.25 (docs/12, 11.1): `?thread_id=` takes both.
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      toCompatId(BigInt(thread.id)).toString(),
    );
  });
});

test('a webhook’s images reach the app through the image proxy, never from their website', async ({
  page,
}) => {
  // Klang 0.0.25 (docs/09, its image proxy section): the embed's image, thumbnail and icons and
  // the avatar for one message go out with their address in the proxy; Discord's CDNs, nowhere.
  const SOURCE = 'https://images.klang.test';
  const ana = await registered('Ana');
  const ctx = await apiRequest.newContext();
  const created = await ctx.post(`${API}/api/v1/guilds`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { name: 'Con imágenes' },
  });
  const server = (await created.json()) as { id: string; channels: { id: string; type: string }[] };
  const general = server.channels.find((c) => c.type === 'text')?.id ?? '';
  const webhook = (await (
    await ctx.post(`${API}/api/v1/channels/${general}/webhooks`, {
      headers: { ...ORIGIN, cookie: ana.cookie },
      data: { name: 'Deploys' },
    })
  ).json()) as { url: string };

  const image = await landscape(page, 640, 360);
  const { proxied, direct } = await simulateImageProxy(page, image, [
    SOURCE,
    'https://cdn.discordapp.com',
  ]);
  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${general}`);
  await expect(page.getByLabel('Escribe un mensaje')).toBeVisible();

  const posted = await (
    await apiRequest.newContext()
  ).post(`${webhook.url}?wait=true`, {
    headers: { 'content-type': 'application/json' },
    data: {
      content: 'Con capturas',
      avatar_url: `${SOURCE}/avatar.png`,
      embeds: [
        {
          title: 'web 0.0.25',
          author: { name: 'CI', icon_url: `${SOURCE}/author.png` },
          footer: { text: 'main', icon_url: `${SOURCE}/footer.png` },
          image: { url: `${SOURCE}/screenshot.png` },
          thumbnail: { url: 'https://cdn.discordapp.com/icons/1/abc.png' },
        },
      ],
    },
  });
  expect(posted.status()).toBe(200);
  const message = (await posted.json()) as { id: string };
  const row = page.locator(`article[data-message-id="${String(fromAnyId(BigInt(message.id)))}"]`);
  const embed = row.locator('[data-rich-embed]');
  await expect(embed).toBeVisible();

  // Every image of the message (the avatar and the embed's three) is a proxy address that carries
  // its website's URL; Discord's thumbnail isn't there.
  const images = row.locator('img');
  await expect(images).toHaveCount(4);
  await expect
    .poll(async () =>
      (
        await Promise.all(
          (await images.all()).map(async (img) => proxiedSource(await img.getAttribute('src'))),
        )
      ).sort(),
    )
    .toEqual([
      `${SOURCE}/author.png`,
      `${SOURCE}/avatar.png`,
      `${SOURCE}/footer.png`,
      `${SOURCE}/screenshot.png`,
    ]);
  // And they load (here the proxy is simulated; its tests are apps/image-proxy's).
  for (const img of await images.all()) {
    await expect
      .poll(() => img.evaluate((element: HTMLImageElement) => element.naturalWidth))
      .toBeGreaterThan(0);
  }
  await expect.poll(() => proxied.length).toBeGreaterThanOrEqual(4);
  expect(direct).toEqual([]);
});
