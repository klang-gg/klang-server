import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

import { expect, test, type APIRequestContext, type Page } from './utils/test.js';
import {
  API,
  ORIGIN,
  openDm,
  createUser,
  makeFriends,
  signIn,
  type TestUser,
} from './utils/users.js';

/**
 * Where a conversation's scroll stays: at the bottom on entering, at the bottom even if an
 * image loads late, and still when loading the earlier ones.
 */

function seed(channelId: string, guildId: string, authors: string[], count: number): void {
  execFileSync(
    'pnpm',
    [
      '--filter',
      '@klang/db',
      'run',
      'seed',
      '--',
      '--channel',
      channelId,
      '--guild',
      guildId,
      '--authors',
      authors.join(','),
      '--count',
      String(count),
    ],
    { cwd: join(process.cwd(), '..', '..'), stdio: 'pipe', shell: true },
  );
}

/** How much is left below what's visible in the open conversation. */
async function distanceToBottom(page: Page): Promise<number> {
  return page
    .getByRole('log')
    .evaluate((log) => log.scrollHeight - log.scrollTop - log.clientHeight);
}

/** A real 400 × 300 image, made in the browser. */
async function largeImage(page: Page): Promise<Buffer> {
  const base64 = await page.evaluate(async () => {
    const canvas = new OffscreenCanvas(400, 300);
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.fillStyle = '#7c3aed';
      ctx.fillRect(0, 0, 400, 300);
    }
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  });
  return Buffer.from(base64, 'base64');
}

/**
 * A message with an image **without dimensions**, like the ones uploaded before the client
 * sent them: it has no reserved space and grows on loading.
 */
async function sendImageWithoutDimensions(
  context: APIRequestContext,
  user: TestUser,
  channelId: string,
  png: Buffer,
): Promise<void> {
  const headers = { ...ORIGIN, cookie: user.cookie };
  const ticket = (await (
    await context.post(`${API}/api/v1/channels/${channelId}/attachments`, {
      headers,
      data: { filename: 'tarde.png', contentType: 'image/png', sizeBytes: png.length },
    })
  ).json()) as { id: string; uploadUrl: string; contentType: string };
  await context.put(ticket.uploadUrl, {
    headers: { 'content-type': ticket.contentType },
    data: png,
  });
  await context.post(`${API}/api/v1/channels/${channelId}/messages`, {
    headers,
    data: { content: 'Mira la foto', attachmentIds: [ticket.id] },
  });
}

test('the scroll stays at the bottom when switching conversations and even if an image loads late', async ({
  page,
  playwright,
}) => {
  test.setTimeout(90_000);
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const cc = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  const carla = await createUser(cc, 'Carla');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  await makeFriends({ context: ca, user: ana }, { context: cc, user: carla });
  const withLuis = await openDm(ca, ana, [luis.id]);
  const withCarla = await openDm(ca, ana, [carla.id]);
  seed(withLuis.channelId, withLuis.guildId, [ana.id, luis.id], 300);
  seed(withCarla.channelId, withCarla.guildId, [ana.id, carla.id], 300);

  await signIn(page, ana);
  const png = await largeImage(page);
  await sendImageWithoutDimensions(cl, luis, withLuis.channelId, png);

  // The image takes a while to arrive: it grows when the conversation has already been painted.
  await page.route('**/adjuntos/**', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.continue();
  });

  await test.step('on entering, at the bottom; and still at the bottom when the image loads', async () => {
    await page.goto(`/messages/${withLuis.channelId}`);
    const photo = page.getByRole('img', { name: 'tarde.png' });
    await expect(photo).toBeVisible();
    await expect
      .poll(() => photo.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth))
      .toBe(400);
    await expect.poll(() => distanceToBottom(page)).toBeLessThan(5);
  });

  await test.step('when switching conversation and back, at the bottom each time', async () => {
    for (const [name, id] of [
      ['Carla', withCarla.channelId],
      ['Luis', withLuis.channelId],
      ['Carla', withCarla.channelId],
    ] as const) {
      await page
        .getByRole('navigation', { name: 'Conversaciones' })
        .getByRole('link', { name })
        .click();
      await expect(page).toHaveURL(new RegExp(id));
      await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
      await expect.poll(() => distanceToBottom(page)).toBeLessThan(5);
      // And it doesn't let go when the rows finish being measured.
      await page.waitForTimeout(400);
      expect(await distanceToBottom(page)).toBeLessThan(5);
    }
  });

  await test.step("when loading the earlier ones, what's being read doesn't move", async () => {
    const log = page.getByRole('log');
    await page.route(
      (url) => url.pathname.endsWith('/messages') && url.searchParams.has('before'),
      async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 800));
        await route.continue();
      },
    );
    // The earlier page takes a while: there's time to see where everything was before it
    // arrives.
    await log.hover();
    // Upwards until the earlier page is requested.
    for (let i = 0; i < 40; i++) {
      await page.mouse.wheel(0, -1500);
      if (await page.getByText('Cargando lo anterior').isVisible()) break;
    }
    // The first message visible before the page arrives...
    const { id, before } = await log.evaluate((node) => {
      const top = node.getBoundingClientRect().top;
      const rows = [...node.querySelectorAll<HTMLElement>('article[data-message-id]')];
      const row = rows.find((r) => r.getBoundingClientRect().top >= top + 60);
      return {
        id: row?.getAttribute('data-message-id') ?? '',
        before: row?.getBoundingClientRect().top ?? 0,
      };
    });
    expect(id).not.toBe('');
    await expect(page.getByText('Cargando lo anterior')).toBeHidden({ timeout: 10_000 });
    // ...is still in the same place afterwards.
    const after = await page
      .locator(`article[data-message-id="${id}"]`)
      .evaluate((node) => node.getBoundingClientRect().top);
    expect(Math.abs(after - before)).toBeLessThan(4);
  });
});
