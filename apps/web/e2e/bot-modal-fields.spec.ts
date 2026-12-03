import { request as apiRequest, type APIRequestContext, type Page } from '@playwright/test';

import {
  answer,
  connectBot,
  developer,
  installBot,
  registerCommands,
  type GatewayFrame,
  type InstalledBot,
  type InteractionFrame,
} from './utils/commands.js';
import { expect, test } from './utils/test.js';
import { API, ORIGIN, signIn, type TestUser } from './utils/users.js';

/**
 * The modal fields of Klang 0.0.28 (U7; docs/08, "Los modales"; docs/12, 12.4) in the web, against
 * the real stack: a bot connected to the bots' gateway answers a slash command with a modal that
 * has a file upload, a radio group, a checkbox group and a checkbox, as a library sends it; Ana
 * fills it with the keyboard and the mouse, a file of the wrong type is refused before uploading,
 * a PNG goes up the normal way, and the bot gets the values and `resolved.attachments`.
 */

interface Stage {
  readonly ana: TestUser;
  readonly guildId: string;
  readonly channelId: string;
  readonly bot: InstalledBot;
}

async function stage(ctx: APIRequestContext): Promise<Stage> {
  const ana = await developer(ctx, 'Ana');
  const server = (await (
    await ctx.post(`${API}/api/v1/guilds`, {
      headers: { ...ORIGIN, cookie: ana.cookie },
      data: { name: 'Fallos' },
    })
  ).json()) as { id: string; channels: { id: string }[] };
  const channelId = server.channels[0]?.id ?? '';
  const bot = await installBot(
    ctx,
    ana,
    server.id,
    `Taller ${Math.random().toString(36).slice(2, 5)}`,
  );
  await registerCommands(ctx, bot, server.id, [{ name: 'fallo', description: 'Cuenta un fallo' }]);
  return { ana, guildId: server.id, channelId, bot };
}

/** The modal, as a library sends it (snake_case, Discord's numbers). */
const BUG_MODAL = {
  type: 9,
  data: {
    custom_id: 'bug',
    title: 'Cuenta un fallo',
    components: [
      {
        type: 18,
        label: 'Capturas',
        description: 'Una o dos imágenes de lo que viste',
        component: { type: 19, custom_id: 'shots', max_values: 2, file_types: ['image'] },
      },
      {
        type: 18,
        label: 'Dónde pasó',
        component: {
          type: 21,
          custom_id: 'where',
          options: [
            { value: 'web', label: 'En la web', description: 'En el navegador' },
            { value: 'desktop', label: 'En el escritorio' },
            { value: 'phone', label: 'En el móvil' },
          ],
        },
      },
      {
        type: 18,
        label: 'Qué falló',
        component: {
          type: 22,
          custom_id: 'what',
          max_values: 2,
          options: [
            { value: 'chat', label: 'El chat' },
            { value: 'voice', label: 'La voz' },
            { value: 'video', label: 'El vídeo' },
          ],
        },
      },
      {
        type: 18,
        label: 'Podéis escribirme',
        component: { type: 23, custom_id: 'contact', default: true },
      },
    ],
  },
};

/** A 1×1 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

function interactionsOf(frames: readonly GatewayFrame[], type: number): InteractionFrame[] {
  return frames
    .filter((frame) => frame.t === 'INTERACTION_CREATE')
    .map((frame) => frame.d as InteractionFrame)
    .filter((interaction) => interaction.type === type);
}

function present<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('missing');
  return value;
}

/** What a `MODAL_SUBMIT` carries, by `custom_id`. */
function submitted(interaction: InteractionFrame): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const data = interaction.data as unknown as {
    components: { component: { custom_id: string; value?: unknown; values?: unknown } }[];
  };
  for (const { component } of data.components) {
    out[component.custom_id] = 'values' in component ? component.values : component.value;
  }
  return out;
}

async function useCommand(page: Page): Promise<void> {
  const field = page.getByRole('textbox', { name: 'Escribe un mensaje' });
  await field.click();
  await field.fill('/fallo');
  await field.press('Enter');
  await expect(page.getByRole('group', { name: 'Usando /fallo' })).toBeFocused();
  await page.keyboard.press('Enter');
}

test('a bot’s modal with a file upload, a radio group, checkboxes and a checkbox', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const ctx = await apiRequest.newContext();
  const { ana, guildId, channelId, bot } = await stage(ctx);
  const gateway = await connectBot(bot.token);
  try {
    const page = await (await browser.newContext()).newPage();
    await signIn(page, ana);
    await page.goto(`/servers/${guildId}/${channelId}`);
    const dialog = page.getByRole('dialog', { name: 'Cuenta un fallo' });
    const where = dialog.getByRole('radiogroup', { name: 'Dónde pasó' });
    const what = dialog.getByRole('group', { name: 'Qué falló' });
    const files = dialog.locator('input[type="file"]');

    await test.step('the bot opens it: each field with its options and the bot’s default', async () => {
      await useCommand(page);
      await expect.poll(() => interactionsOf(gateway.frames, 2).length).toBe(1);
      await answer(ctx, present(interactionsOf(gateway.frames, 2)[0]), BUG_MODAL);
      await expect(dialog).toBeVisible();
      // The first field takes the focus: the file upload's button.
      await expect(dialog.getByRole('button', { name: 'Capturas Elige ficheros' })).toBeFocused();
      await expect(dialog).toContainText('Una o dos imágenes de lo que viste');
      await expect(dialog).toContainText('Hasta 2 ficheros · solo imágenes');
      await expect(where.getByRole('radio')).toHaveCount(3);
      await expect(where).toContainText('En el navegador');
      await expect(what.getByRole('checkbox')).toHaveCount(3);
      await expect(dialog.getByRole('checkbox', { name: 'Podéis escribirme' })).toBeChecked();
      expect(await files.getAttribute('accept')).toContain('.png');
    });

    await test.step('Submit with nothing chosen: each mistake under its field', async () => {
      await dialog.getByRole('button', { name: 'Enviar' }).click();
      await expect(dialog.getByText('Sube un fichero.')).toBeVisible();
      await expect(dialog.getByText('Elige una opción.')).toHaveCount(2);
      await expect(where).toHaveAttribute('aria-invalid', 'true');
      expect(interactionsOf(gateway.frames, 5)).toHaveLength(0);
    });

    await test.step('a radio group with the keyboard, a checkbox group up to its maximum', async () => {
      await where.getByRole('radio', { name: /En la web/ }).focus();
      await page.keyboard.press('ArrowDown');
      await expect(where.getByRole('radio', { name: 'En el escritorio' })).toBeChecked();
      await what.getByText('El chat').click();
      await what.getByText('La voz').click();
      await expect(what.getByRole('checkbox', { name: 'El chat' })).toBeChecked();
      // At its maximum, the one left can't be ticked.
      await expect(what.getByRole('checkbox', { name: 'El vídeo' })).toBeDisabled();
      await expect(dialog.getByText('Elige una opción.')).toHaveCount(0);
      await dialog.getByText('Podéis escribirme').click();
      await expect(dialog.getByRole('checkbox', { name: 'Podéis escribirme' })).not.toBeChecked();
    });

    await test.step('a file of another type is refused before it goes up', async () => {
      await files.setInputFiles({
        name: 'notas.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('hola'),
      });
      await expect(dialog.getByText('La aplicación no acepta este tipo de fichero.')).toBeVisible();
      await expect(dialog.locator('[data-modal-file]')).toHaveCount(0);
    });

    await test.step('a PNG goes up: its row, its size, and it can be taken out', async () => {
      await files.setInputFiles({ name: 'fallo.png', mimeType: 'image/png', buffer: PNG });
      await expect(dialog.locator('[data-modal-file="done"]')).toContainText('fallo.png');
      await expect(dialog.getByText('Sube un fichero.')).toHaveCount(0);
      await files.setInputFiles({ name: 'otro.png', mimeType: 'image/png', buffer: PNG });
      await expect(dialog.locator('[data-modal-file="done"]')).toHaveCount(2);
      // Full: the button can't add more.
      await expect(dialog.getByRole('button', { name: 'Capturas Elige ficheros' })).toBeDisabled();
      await dialog.getByRole('button', { name: 'Quitar otro.png' }).click();
      await expect(dialog.locator('[data-modal-file]')).toHaveCount(1);
    });

    await test.step('sent: the bot gets the values and the file, and answers', async () => {
      await dialog.getByRole('button', { name: 'Enviar' }).click();
      await expect(dialog).toBeHidden();
      await expect.poll(() => interactionsOf(gateway.frames, 5).length).toBe(1);
      const sent = present(interactionsOf(gateway.frames, 5)[0]);
      const values = submitted(sent);
      expect(values).toMatchObject({
        where: 'desktop',
        what: ['chat', 'voice'],
        contact: false,
      });
      const shots = values['shots'] as string[];
      expect(shots).toHaveLength(1);
      const resolved = (
        sent.data as unknown as { resolved: { attachments: Record<string, unknown> } }
      ).resolved;
      expect(resolved.attachments[present(shots[0])]).toMatchObject({
        filename: 'fallo.png',
        content_type: 'image/png',
        size: PNG.length,
        ephemeral: true,
      });
      await answer(ctx, sent, { type: 4, data: { content: 'Gracias, lo miramos.' } });
      await expect(page.locator('article', { hasText: 'Gracias, lo miramos.' })).toBeVisible();
    });
  } finally {
    gateway.close();
    await ctx.dispose();
  }
});
