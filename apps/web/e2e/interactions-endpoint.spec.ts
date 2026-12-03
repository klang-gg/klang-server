import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { DEVELOPER_TERMS_VERSION } from '@klang/shared';

import { sql } from './utils/staff.js';
import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import { API, ORIGIN, WEB, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * The interactions URL in the developer portal (Klang 0.0.26, U5; docs/12, 6.2; docs/08, the
 * portal): the General tab shows the public key with "Copy", and the URL is saved only if it
 * passes the check, which the real API runs against a bot this test serves on the machine (the
 * test stack has `INTERACTIONS_ALLOW_LOCAL=true`). A bot that answers PONG without checking the
 * signature is refused, saying why; an address on a private network too; a correct one is saved
 * and can be stopped.
 *
 * If `E2E_CAPTURAS` names a folder, it leaves there the screenshots (light and dark, desktop and
 * phone width) for the user to approve.
 */

const SCREENSHOTS = process.env['E2E_CAPTURAS'];

async function screenshot(page: Page, name: string): Promise<void> {
  if (!SCREENSHOTS) return;
  const size = page.viewportSize() ?? { width: 1280, height: 720 };
  const base = await page.evaluate(() => document.documentElement.dataset['theme'] ?? 'dark');
  for (const [width, height, form] of [
    [1280, 900, 'escritorio'],
    [390, 844, 'movil'],
  ] as const) {
    await page.setViewportSize({ width, height });
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((value) => {
        document.documentElement.dataset['theme'] = value;
      }, theme);
      await page.locator('[data-interactions-endpoint]').scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
      await page.screenshot({
        path: `${SCREENSHOTS}/${name}-${form}-${theme === 'light' ? 'claro' : 'oscuro'}.png`,
        fullPage: true,
      });
    }
  }
  await page.evaluate((value) => {
    document.documentElement.dataset['theme'] = value;
  }, base);
  await page.setViewportSize(size);
}

/** What `discord-interactions` does with a request, by hand: Ed25519 over `timestamp + body`. */
async function verified(publicKey: string, signature: string, timestamp: string, body: string) {
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      Buffer.from(publicKey, 'hex'),
      { name: 'Ed25519' },
      false,
      ['verify'],
    );
    return await crypto.subtle.verify(
      'Ed25519',
      key,
      Buffer.from(signature, 'hex'),
      Buffer.from(timestamp + body, 'utf8'),
    );
  } catch {
    return false;
  }
}

/**
 * A bot on this machine: `/good` checks every request (PONG, or 401 on a bad signature), `/lazy`
 * answers PONG to anything.
 */
function startBot(publicKey: () => string): Promise<{ server: Server; base: string }> {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      void (async () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const ok = await verified(
          publicKey(),
          String(request.headers['x-signature-ed25519'] ?? ''),
          String(request.headers['x-signature-timestamp'] ?? ''),
          body,
        );
        if (request.url === '/good' && !ok) {
          response.writeHead(401).end('invalid request signature');
          return;
        }
        response.writeHead(200, { 'content-type': 'application/json' }).end('{"type":1}');
      })();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        base: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
      });
    });
  });
}

async function developer(name: string): Promise<TestUser> {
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
  sql(
    `INSERT INTO bot_developers (user_id, note) VALUES (${user.id}, 'e2e') ON CONFLICT DO NOTHING;`,
  );
  return { ...user, username: `e2e${suffix}` };
}

test('General: the public key with Copy, and the interactions URL saved only if it passes the check', async ({
  page,
  context,
}) => {
  test.setTimeout(120_000);
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: WEB });
  const ana = await developer('Ana');
  const ctx = await apiRequest.newContext();
  const created = await ctx.post(`${API}/api/v1/applications`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { name: 'Dado', acceptTermsVersion: DEVELOPER_TERMS_VERSION },
  });
  expect(created.status()).toBe(201);
  const app = ((await created.json()) as { application: { id: string; verifyKey: string } })
    .application;
  const bot = await startBot(() => app.verifyKey);

  try {
    await signIn(page, ana);
    await page.goto(`/developers/${app.id}`);
    const field = page.getByLabel('URL de interacciones');
    const save = page.getByRole('button', { name: 'Guardar la URL' });

    await test.step('the public key, as the API has it, with Copy', async () => {
      await expect(page.locator('[data-public-key]')).toHaveText(app.verifyKey);
      await page
        .locator('[data-public-key]')
        .locator('..')
        .getByRole('button', { name: 'Copiar' })
        .click();
      await expect
        .poll(() => page.evaluate(() => navigator.clipboard.readText()))
        .toBe(app.verifyKey);
      await expect(field).toHaveValue('');
      await expect(save).toBeDisabled();
      await screenshot(page, 'u5-1-general');
    });

    await test.step('a bot that doesn’t check signatures: refused, saying why', async () => {
      await field.fill(`${bot.base}/lazy`);
      await save.click();
      await expect(
        page.getByText('Tu bot ha aceptado una petición con una firma que no vale'),
      ).toBeVisible();
      await expect(page.getByText('(ha contestado 200)')).toBeVisible();
      await screenshot(page, 'u5-2-firma');
    });

    await test.step('an address on a private network: refused before asking', async () => {
      await field.fill('https://10.0.0.5/interactions');
      await save.click();
      await expect(page.getByText('Esa dirección está en una red privada.')).toBeVisible();
      await field.fill('http://bot.ejemplo.com/i');
      await save.click();
      await expect(page.getByText('Usa una dirección https')).toBeVisible();
    });

    await test.step('a correct bot: saved, and it stays', async () => {
      await field.fill(`${bot.base}/good`);
      await save.click();
      await expect(page.locator('[data-interactions-endpoint]').getByRole('status')).toHaveText(
        'Guardada. Las interacciones van ahora a esta URL.',
      );
      await screenshot(page, 'u5-3-guardada');
      await page.reload();
      await expect(field).toHaveValue(`${bot.base}/good`);
    });

    await test.step('stopping it: back to the gateway', async () => {
      await page.getByRole('button', { name: 'Dejar de usarla' }).click();
      await expect(page.locator('[data-interactions-endpoint]').getByRole('status')).toHaveText(
        'Quitada. Las interacciones vuelven a ir por el gateway.',
      );
      await expect(field).toHaveValue('');
      await page.reload();
      await expect(field).toHaveValue('');
    });
  } finally {
    bot.server.close();
  }
});
