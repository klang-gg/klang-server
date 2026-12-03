import { execFileSync } from 'node:child_process';

import { request as apiRequest, type APIRequestContext, type Page } from '@playwright/test';

import { compat } from './utils/bots.js';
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
import { API, ORIGIN, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * A bot's modals in the web (Klang 0.0.27, U6; docs/08, "Componentes de bots"; docs/12, C.5),
 * against the real stack: a bot connected to the bots' gateway answers a slash command and a
 * button with a modal (callback 9), as a library does; Ana fills it (text, a paragraph, a text
 * select and a person select with the mentions' search) and sends it; the bot gets the
 * `MODAL_SUBMIT` with what she wrote and answers, and that answer is what she sees. Also the
 * mistakes checked before sending, one the server finds (2113, the modal stays), a modal that's
 * no longer open (5084, it closes), and Cancel and Escape, which send nothing.
 */

const VALKEY_DB = process.env['E2E_VALKEY_DB'] ?? '0';

interface Stage {
  readonly ana: TestUser;
  readonly guildId: string;
  readonly channelId: string;
  readonly bot: InstalledBot;
}

async function stage(ctx: APIRequestContext, luisCtx: APIRequestContext): Promise<Stage> {
  const ana = await developer(ctx, 'Ana');
  const luis = await createUser(luisCtx, 'Luis');
  const server = (await (
    await ctx.post(`${API}/api/v1/guilds`, {
      headers: { ...ORIGIN, cookie: ana.cookie },
      data: { name: 'Formularios' },
    })
  ).json()) as { id: string; channels: { id: string }[] };
  const channelId = server.channels[0]?.id ?? '';
  const { code } = (await (
    await ctx.post(`${API}/api/v1/channels/${channelId}/invites`, {
      headers: { ...ORIGIN, cookie: ana.cookie },
      data: {},
    })
  ).json()) as { code: string };
  await luisCtx.post(`${API}/api/v1/invites/${code}`, {
    headers: { ...ORIGIN, cookie: luis.cookie },
  });
  const bot = await installBot(
    ctx,
    ana,
    server.id,
    `Formas ${Math.random().toString(36).slice(2, 5)}`,
  );
  await registerCommands(ctx, bot, server.id, [
    { name: 'opinion', description: 'Danos tu opinión' },
  ]);
  return { ana, guildId: server.id, channelId, bot };
}

/** The modal of the slash command, as a library sends it (snake_case, Discord's numbers). */
const OPINION_MODAL = {
  type: 9,
  data: {
    custom_id: 'opinion',
    title: 'Tu opinión',
    components: [
      { type: 10, content: 'Cuéntanos **qué tal** te va.' },
      {
        type: 18,
        label: 'Nombre',
        description: 'Cómo quieres que te llamemos',
        component: {
          type: 4,
          custom_id: 'name',
          style: 1,
          min_length: 2,
          max_length: 20,
          placeholder: 'Tu nombre',
        },
      },
      {
        type: 18,
        label: 'Color',
        component: {
          type: 3,
          custom_id: 'colour',
          placeholder: 'Elige un color',
          options: [
            { label: 'Rojo', value: 'red' },
            { label: 'Verde', value: 'green' },
          ],
        },
      },
      // Discord's older form: an action row with a text input that carries its label.
      {
        type: 1,
        components: [
          {
            type: 4,
            custom_id: 'more',
            label: 'Algo más',
            style: 2,
            required: false,
            value: 'Nada',
          },
        ],
      },
    ],
  },
};

/** The modal of the button: a person select. */
const WHO_MODAL = {
  type: 9,
  data: {
    custom_id: 'who',
    title: 'Elige a alguien',
    components: [
      {
        type: 18,
        label: 'Persona',
        component: { type: 5, custom_id: 'person', placeholder: 'Busca a alguien' },
      },
    ],
  },
};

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

/** What a `MODAL_SUBMIT` carries, by `custom_id`: a text input's value, a select's values. */
function submitted(interaction: InteractionFrame): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const walk = (node: unknown): void => {
    if (typeof node !== 'object' || node === null) return;
    const item = node as Record<string, unknown>;
    if (typeof item['custom_id'] === 'string' && ('value' in item || 'values' in item)) {
      out[item['custom_id']] = item['value'] ?? item['values'];
    }
    walk(item['component']);
    if (Array.isArray(item['components'])) item['components'].forEach(walk);
  };
  const data = interaction.data as unknown as { components?: unknown[] };
  data.components?.forEach(walk);
  return out;
}

async function useCommand(page: Page): Promise<void> {
  const field = page.getByRole('textbox', { name: 'Escribe un mensaje' });
  await field.click();
  await field.fill('/opinion');
  await field.press('Enter');
  await expect(page.getByRole('group', { name: 'Usando /opinion' })).toBeFocused();
  await page.keyboard.press('Enter');
}

test('a bot’s modal from a slash command: checked, sent, refused by the server and answered', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const ctx = await apiRequest.newContext();
  const luisCtx = await apiRequest.newContext();
  const { ana, guildId, channelId, bot } = await stage(ctx, luisCtx);
  const gateway = await connectBot(bot.token);
  try {
    const page = await (await browser.newContext()).newPage();
    await signIn(page, ana);
    await page.goto(`/servers/${guildId}/${channelId}`);
    const dialog = page.getByRole('dialog', { name: 'Tu opinión' });

    await test.step('the bot answers the command with a modal: it opens with its fields', async () => {
      await useCommand(page);
      await expect.poll(() => interactionsOf(gateway.frames, 2).length).toBe(1);
      await answer(ctx, present(interactionsOf(gateway.frames, 2)[0]), OPINION_MODAL);
      await expect(dialog).toBeVisible();
      // The command's row ends when the modal comes: nothing waits behind it.
      await expect(page.locator('[data-interaction-row]')).toHaveCount(0);
      await expect(dialog).toContainText(bot.name);
      await expect(dialog.locator('[data-modal-text] strong')).toHaveText('qué tal');
      const name = dialog.getByRole('textbox', { name: 'Nombre' });
      await expect(name).toBeFocused();
      await expect(name).toHaveAttribute('placeholder', 'Tu nombre');
      await expect(dialog).toContainText('Cómo quieres que te llamemos');
      // The older form, as a label; optional, and with the bot's text in it.
      await expect(dialog.getByRole('textbox', { name: 'Algo más' })).toHaveValue('Nada');
      await expect(dialog).toContainText('Opcional');
    });

    await test.step('mistakes are shown in their place before anything is sent', async () => {
      await dialog.getByRole('button', { name: 'Enviar' }).click();
      await expect(dialog.getByText('Rellena este campo.')).toBeVisible();
      await expect(dialog.getByText('Elige una opción.')).toBeVisible();
      await expect(dialog.getByRole('textbox', { name: 'Nombre' })).toBeFocused();
      await page.keyboard.type('A');
      await expect(dialog.getByText('Escribe al menos 2 caracteres.')).toBeVisible();
      expect(interactionsOf(gateway.frames, 5)).toHaveLength(0);
    });

    await test.step('the counter shows near the limit', async () => {
      const name = dialog.getByRole('textbox', { name: 'Nombre' });
      await expect(dialog.locator('[data-modal-counter]')).toHaveCount(0);
      await name.fill('Ana María López G');
      await expect(dialog.locator('[data-modal-counter]')).toHaveText(/^17\/20/);
      await name.fill('Ana');
      await expect(dialog.locator('[data-modal-counter]')).toHaveCount(0);
    });

    await test.step('a select of the modal chooses without sending', async () => {
      await dialog.getByRole('combobox', { name: 'Color' }).click();
      await page
        .getByRole('listbox', { name: 'Elige un color' })
        .getByRole('option', { name: 'Verde' })
        .click();
      await expect(dialog.getByRole('combobox', { name: 'Color' })).toContainText('Verde');
      await expect(dialog.getByText('Elige una opción.')).toHaveCount(0);
      await expect(dialog).toBeVisible();
    });

    await test.step('the server refuses a field (2113): shown there, and the modal stays', async () => {
      // What reaches the server is changed on the way, so its own check is the one that fails.
      await page.route(`${API}/api/v1/interactions`, async (route) => {
        const body = route.request().postDataJSON() as {
          fields: { customId: string; value?: string }[];
        };
        const fields = body.fields.map((field) =>
          field.customId === 'name' ? { ...field, value: 'A' } : field,
        );
        await route.continue({ postData: JSON.stringify({ ...body, fields }) });
      });
      await dialog.getByRole('textbox', { name: 'Nombre' }).press('Enter');
      await expect(dialog.getByText('Escribe al menos 2 caracteres.')).toBeVisible();
      await expect(dialog).toBeVisible();
      await expect(page.locator('[data-interaction-row]')).toHaveCount(0);
      await page.unroute(`${API}/api/v1/interactions`);
      // Changing the field takes the server's mistake away.
      await dialog.getByRole('textbox', { name: 'Nombre' }).fill('Ana B');
      await expect(dialog.getByText('Escribe al menos 2 caracteres.')).toHaveCount(0);
    });

    await test.step('sent: the modal closes, the command’s row waits, the bot’s answer takes its place', async () => {
      // Ctrl+Enter from the paragraph sends it too.
      await dialog.getByRole('textbox', { name: 'Algo más' }).fill('Todo bien');
      await dialog.getByRole('textbox', { name: 'Algo más' }).press('Control+Enter');
      await expect(dialog).toBeHidden();
      const row = page.locator('[data-interaction-row]');
      await expect(row).toContainText('Enviando /opinion…');
      await expect.poll(() => interactionsOf(gateway.frames, 5).length).toBe(1);
      const sent = present(interactionsOf(gateway.frames, 5)[0]);
      expect((sent.data as unknown as { custom_id: string }).custom_id).toBe('opinion');
      expect(submitted(sent)).toEqual({ name: 'Ana B', colour: ['green'], more: 'Todo bien' });
      await answer(ctx, sent, { type: 5 });
      await expect(row).toContainText(`${bot.name} está pensando…`);
      await ctx.patch(`${API}/api/v10/webhooks/${bot.compatId}/${sent.token}/messages/@original`, {
        headers: { 'content-type': 'application/json' },
        data: { content: 'Gracias, Ana B.' },
      });
      await expect(page.locator('article', { hasText: 'Gracias, Ana B.' })).toBeVisible();
      await expect(row).toHaveCount(0);
    });

    await test.step('a modal no longer open (5084): it closes and says so', async () => {
      await useCommand(page);
      await expect.poll(() => interactionsOf(gateway.frames, 2).length).toBe(2);
      await answer(ctx, present(interactionsOf(gateway.frames, 2)[1]), OPINION_MODAL);
      await expect(dialog).toBeVisible();
      await dialog.getByRole('textbox', { name: 'Nombre' }).fill('Ana');
      await dialog.getByRole('combobox', { name: 'Color' }).click();
      await page
        .getByRole('listbox', { name: 'Elige un color' })
        .getByRole('option', { name: 'Rojo' })
        .click();
      // As if its 15 minutes were over: the modal is gone from Valkey before it arrives.
      await page.route(`${API}/api/v1/interactions`, async (route) => {
        const { interactionId } = route.request().postDataJSON() as { interactionId: string };
        execFileSync('docker', [
          'exec',
          'klang-valkey',
          'valkey-cli',
          '-n',
          VALKEY_DB,
          'DEL',
          `interaction-modal:${interactionId}`,
        ]);
        await route.continue();
      });
      await dialog.getByRole('button', { name: 'Enviar' }).click();
      await expect(dialog).toBeHidden();
      await expect(page.getByText('Este formulario ya no está abierto')).toBeVisible();
      await expect(page.locator('[data-interaction-row]')).toHaveCount(0);
      await page.unroute(`${API}/api/v1/interactions`);
      expect(interactionsOf(gateway.frames, 5)).toHaveLength(1);
    });
  } finally {
    gateway.close();
    await ctx.dispose();
    await luisCtx.dispose();
  }
});

test('a bot’s modal from a button: only in the tab that pressed, a person select, Cancel and Escape, and the message updated', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const ctx = await apiRequest.newContext();
  const luisCtx = await apiRequest.newContext();
  const { ana, guildId, channelId, bot } = await stage(ctx, luisCtx);
  const gateway = await connectBot(bot.token);
  try {
    const posted = await ctx.post(`${API}/api/v10/channels/${compat(channelId)}/messages`, {
      headers: { authorization: `Bot ${bot.token}`, 'content-type': 'application/json' },
      data: {
        content: '¿A quién invitamos?',
        components: [
          {
            type: 1,
            components: [{ type: 2, style: 1, label: 'Elegir', custom_id: 'choose' }],
          },
        ],
      },
    });
    expect(posted.ok()).toBe(true);
    const messageId = ((await posted.json()) as { id: string }).id;

    const page = await (await browser.newContext()).newPage();
    await signIn(page, ana);
    await page.goto(`/servers/${guildId}/${channelId}`);
    const message = page.locator('article', { hasText: '¿A quién invitamos?' });
    const button = message.getByRole('button', { name: 'Elegir' });
    const dialog = page.getByRole('dialog', { name: 'Elige a alguien' });

    // Ana's second tab, in the same channel: the modal isn't its.
    const other = await page.context().newPage();
    await other.goto(`/servers/${guildId}/${channelId}`);
    await expect(other.locator('article', { hasText: '¿A quién invitamos?' })).toBeVisible();

    const press = async (count: number): Promise<InteractionFrame> => {
      await button.click();
      // The tab that pressed opens it even if it isn't the one in front.
      if (count === 1) await other.bringToFront();
      await expect.poll(() => interactionsOf(gateway.frames, 3).length).toBe(count);
      const pressed = present(interactionsOf(gateway.frames, 3)[count - 1]);
      await answer(ctx, pressed, WHO_MODAL);
      await expect(dialog).toBeVisible();
      // The press ended with the modal: the button is back.
      await expect(button).not.toHaveAttribute('aria-busy');
      return pressed;
    };

    await test.step('Cancel closes it and sends nothing', async () => {
      await press(1);
      await expect(other.getByRole('dialog')).toHaveCount(0);
      await page.bringToFront();
      await expect(dialog.getByRole('combobox', { name: 'Persona' })).toBeFocused();
      await dialog.getByRole('button', { name: 'Cancelar' }).click();
      await expect(dialog).toBeHidden();
    });

    await test.step('so does Escape', async () => {
      await press(2);
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      expect(interactionsOf(gateway.frames, 5)).toHaveLength(0);
    });

    await test.step('a person, found with the search, sent; the bot updates the message', async () => {
      await press(3);
      await dialog.getByRole('combobox', { name: 'Persona' }).click();
      const search = page.getByRole('combobox', { name: 'Buscar', exact: true });
      await search.fill('Lu');
      await page
        .getByRole('listbox', { name: 'Busca a alguien' })
        .getByRole('option', { name: /Luis/ })
        .click();
      await expect(dialog.getByRole('combobox', { name: 'Persona' })).toContainText('@Luis');
      await dialog.getByRole('button', { name: 'Enviar' }).click();
      await expect(dialog).toBeHidden();
      // The message's controls wait, as with a press.
      // (By its mark: while it waits, its label gives way to the dots.)
      await expect(message.locator('[data-component-button="choose"]')).toHaveAttribute(
        'aria-busy',
        'true',
      );
      await expect.poll(() => interactionsOf(gateway.frames, 5).length).toBe(1);
      const sent = present(interactionsOf(gateway.frames, 5)[0]);
      const values = submitted(sent)['person'] as string[];
      expect(values).toHaveLength(1);
      // The modal of a button names the message it came from.
      expect((sent as unknown as { message?: { id: string } }).message?.id).toBe(messageId);
      await answer(ctx, sent, {
        type: 7,
        data: { content: 'Invitamos a Luis.', components: [] },
      });
      await expect(page.locator('article', { hasText: 'Invitamos a Luis.' })).toBeVisible();
      await expect(page.locator('article', { hasText: '¿A quién invitamos?' })).toHaveCount(0);
    });
  } finally {
    gateway.close();
    await ctx.dispose();
    await luisCtx.dispose();
  }
});
