import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import { API, ORIGIN, createUser, signIn } from './utils/users.js';

/** A server of Ana's with its #general channel, and Ana inside. */
async function prepare(page: Page) {
  const ctx = await apiRequest.newContext();
  const ana = await createUser(ctx, 'Ana');
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: {
      username: `e2e${suffix}`,
      displayName: 'Ana',
      email: `e2e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  const server = (await (
    await ctx.post(`${API}/api/v1/guilds`, {
      headers: { ...ORIGIN, cookie: ana.cookie },
      data: { name: 'Con ficheros' },
    })
  ).json()) as { id: string; channels: { id: string }[] };
  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${server.channels[0]?.id ?? ''}`);
  await expect(page.getByLabel('Escribe un mensaje')).toBeVisible();
}

/** Simulates dragging files from the desktop and dropping them on the conversation. */
async function drop(
  page: Page,
  files: { name: string; type: string; content: string }[],
  moment: 'enter' | 'drop',
) {
  await page.evaluate(
    ({ files, moment }) => {
      const data = new DataTransfer();
      for (const f of files) data.items.add(new File([f.content], f.name, { type: f.type }));
      const target = document
        .querySelector('[aria-label="Escribe un mensaje"]')
        ?.closest('section');
      if (!target) throw new Error('No conversation.');
      const types = moment === 'enter' ? ['dragenter', 'dragover'] : ['drop'];
      for (const type of types) {
        target.dispatchEvent(
          new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true }),
        );
      }
    },
    { files, moment },
  );
}

test('dragging a file onto a channel attaches it to the message', async ({ page }) => {
  await prepare(page);
  const note = { name: 'nota.txt', type: 'text/plain', content: 'hola desde el escritorio' };

  await drop(page, [note], 'enter');
  await expect(page.getByText('Suelta para adjuntar a #general')).toBeVisible();

  await drop(page, [note], 'drop');
  await expect(page.getByText('Suelta para adjuntar a #general')).toBeHidden();

  // It stays in the message being written; on sending, it shows up in the conversation.
  await expect(page.getByText('nota.txt')).toBeVisible({ timeout: 10_000 });
  await page.getByLabel('Escribe un mensaje').fill('ahí va');
  await page.getByRole('button', { name: 'Enviar' }).click();
  await expect(
    page.locator('article').filter({ hasText: 'ahí va' }).getByText('nota.txt'),
  ).toBeVisible();
});

/** A real 1×1 PNG: the viewer has to be able to paint it. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',
  'base64',
);

/** A minimal one-page PDF. */
const PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF',
);

test("the viewer: images and PDFs open; what can't be viewed is downloaded", async ({ page }) => {
  await prepare(page);
  const attach = async (files: { name: string; mimeType: string; buffer: Buffer }[]) => {
    await page.locator('input[type="file"]').setInputFiles(files);
  };

  await attach([
    { name: 'uno.png', mimeType: 'image/png', buffer: PNG },
    { name: 'dos.png', mimeType: 'image/png', buffer: PNG },
    { name: 'factura.pdf', mimeType: 'application/pdf', buffer: PDF },
    { name: 'copia.zip', mimeType: 'application/zip', buffer: Buffer.from('PK') },
  ]);
  await expect(page.getByRole('button', { name: 'Quitar copia.zip' })).toBeVisible({
    timeout: 15_000,
  });
  await page.getByRole('button', { name: 'Enviar' }).click();
  const message = page.locator('article').filter({ hasText: 'factura.pdf' });
  await expect(message).toBeVisible({ timeout: 15_000 });

  // An image opens when clicked, and the arrow moves to the next one in the message.
  await message.getByRole('button', { name: 'Ver uno.png' }).click();
  await expect(page.getByRole('dialog', { name: 'uno.png' }).getByRole('img')).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('dialog', { name: 'dos.png' })).toBeVisible();
  await page.keyboard.press('Escape');

  // The PDF, with the browser's viewer (served inline from the attachments domain).
  await message.getByRole('button', { name: 'Ver factura.pdf' }).click();
  const frame = page.getByRole('dialog', { name: 'factura.pdf' }).locator('iframe');
  await expect(frame).toBeVisible();
  const url = await frame.getAttribute('src');
  const response = await page.request.get(url ?? '');
  expect(response.headers()['content-type']).toBe('application/pdf');
  expect(response.headers()['content-disposition'] ?? '').not.toContain('attachment');
  await page.keyboard.press('Escape');

  // A zip can't be viewed: it's still a download.
  await expect(message.getByRole('link', { name: /copia\.zip/ })).toHaveAttribute(
    'download',
    'copia.zip',
  );
});

/**
 * Pastes into the page what the clipboard would carry when copying an image from a website:
 * the image and, with it, its address as text. Into the focused field or, with no focus, into
 * the body.
 */
async function paste(page: Page, name: string, text = 'https://ejemplo.com/foto.png') {
  await page.evaluate(
    ({ base64, name, text }) => {
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const data = new DataTransfer();
      data.items.add(new File([bytes], name, { type: 'image/png' }));
      data.setData('text/plain', text);
      const target = document.activeElement ?? document.body;
      target.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
      );
    },
    { base64: PNG.toString('base64'), name, text },
  );
}

/** What was sent in the last message, through the API. */
async function lastMessageAttachments(page: Page): Promise<string[]> {
  const channel = new URL(page.url()).pathname.split('/').at(-1) ?? '';
  const messages = (await (
    await page.request.get(`${API}/api/v1/channels/${channel}/messages?limit=1`, {
      headers: { origin: ORIGIN.origin },
    })
  ).json()) as { attachments: { filename: string }[] }[];
  return messages[0]?.attachments.map((a) => a.filename) ?? [];
}

const PASTED_NAME = /^pasted-\d{4}-\d{2}-\d{2}-\d{4}\.png$/;

test('pasting an image in the composer attaches it, without its address, and named by date', async ({
  page,
}) => {
  await prepare(page);
  const field = page.getByLabel('Escribe un mensaje');
  await field.fill('mira esto');
  await field.focus();
  await paste(page, 'image.png');

  await expect(page.getByRole('button', { name: /^Quitar pasted-/ })).toBeVisible({
    timeout: 10_000,
  });
  // The text that came with the image isn't pasted.
  await expect(field).toHaveValue('mira esto');
  await page.getByRole('button', { name: 'Enviar' }).click();
  const message = page.locator('article').filter({ hasText: 'mira esto' });
  await expect(message.getByRole('button', { name: /^Ver pasted-/ })).toBeVisible({
    timeout: 10_000,
  });
  const names = await lastMessageAttachments(page);
  expect(names).toHaveLength(1);
  expect(names[0]).toMatch(PASTED_NAME);
});

test('pasting an image with no field focused also attaches it', async ({ page }) => {
  await prepare(page);
  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur();
  });
  await paste(page, 'captura.png');
  // With its name: only what arrives without a meaningful one gets renamed.
  await expect(page.getByRole('button', { name: 'Quitar captura.png' })).toBeVisible({
    timeout: 10_000,
  });
  await expect(page.getByLabel('Escribe un mensaje')).toHaveValue('');
  await page.getByRole('button', { name: 'Enviar' }).click();
  await expect(page.getByRole('button', { name: 'Ver captura.png' })).toBeVisible({
    timeout: 10_000,
  });
});

test("pasting an image while editing a message doesn't attach it and says so", async ({ page }) => {
  await prepare(page);
  const field = page.getByLabel('Escribe un mensaje');
  await field.fill('para editar');
  await field.press('Enter');
  const message = page.locator('article').filter({ hasText: 'para editar' });
  await expect(message).toBeVisible();
  await message.hover();
  await message.getByRole('button', { name: 'Más acciones' }).click();
  await page.getByRole('menuitem', { name: 'Editar mensaje' }).click();
  const editor = page.getByLabel('Editar el mensaje');
  await expect(editor).toBeFocused();

  await paste(page, 'image.png');
  await expect(page.getByText('Al editar un mensaje no se pueden añadir ficheros')).toBeVisible();
  await expect(editor).toHaveValue('para editar');
  await expect(page.getByRole('button', { name: /^Quitar / })).toHaveCount(0);
});
