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
 * Right click › Apps, "Ana used /dado" and who can use each command in Integrations (Klang 0.0.26,
 * U8; docs/08; docs/12, B.9-B.11), against the real stack: a bot connected to the bots' gateway
 * answers each interaction through its callback, as a library does; Ana uses its user command on
 * Luis from the member list and its message command on his message with the keyboard; the answers
 * carry the line of who used what (also in compact mode); and in Server settings › Integrations ›
 * the bot › Commands, a role stops seeing /dado and Luis's picker loses it without reloading.
 */

/** What the e2e reads of an interaction, with the command's type and target. */
interface ContextInteraction extends InteractionFrame {
  readonly data: InteractionFrame['data'] & {
    readonly type?: number;
    readonly target_id?: string;
    readonly resolved?: { users?: Record<string, unknown>; messages?: Record<string, unknown> };
  };
}

const COMMANDS = [
  { name: 'dado', description: 'Tira un dado' },
  { type: 2, name: 'Saludar' },
  { type: 3, name: 'Guardar para luego' },
];

interface Stage {
  readonly ana: TestUser;
  readonly luis: TestUser;
  readonly guildId: string;
  readonly channelId: string;
  readonly mods: string;
  readonly dice: InstalledBot;
}

/** Ana's server, Luis in it with the role Mods, and the bot with a command of each kind. */
async function stage(ctx: APIRequestContext, luisCtx: APIRequestContext): Promise<Stage> {
  const ana = await developer(ctx, 'Ana');
  const luis = await createUser(luisCtx, 'Luis');
  const headers = { ...ORIGIN, cookie: ana.cookie };
  const server = (await (
    await ctx.post(`${API}/api/v1/guilds`, { headers, data: { name: 'Taller' } })
  ).json()) as { id: string; channels: { id: string }[] };
  const channelId = server.channels[0]?.id ?? '';
  const { code } = (await (
    await ctx.post(`${API}/api/v1/channels/${channelId}/invites`, { headers, data: {} })
  ).json()) as { code: string };
  await luisCtx.post(`${API}/api/v1/invites/${code}`, {
    headers: { ...ORIGIN, cookie: luis.cookie },
  });
  const mods = (await (
    await ctx.post(`${API}/api/v1/guilds/${server.id}/roles`, {
      headers,
      data: { name: 'Mods', permissions: '0' },
    })
  ).json()) as { id: string };
  await ctx.put(`${API}/api/v1/guilds/${server.id}/members/${luis.id}/roles/${mods.id}`, {
    headers,
  });
  const dice = await installBot(
    ctx,
    ana,
    server.id,
    `Dado ${Math.random().toString(36).slice(2, 5)}`,
  );
  await registerCommands(ctx, dice, server.id, COMMANDS);
  return { ana, luis, guildId: server.id, channelId, mods: mods.id, dice };
}

/**
 * The bot answers each new interaction as it arrives, like a running bot: `reply` says how. It
 * keeps what it got, for the test to look at.
 */
function answering(
  ctx: APIRequestContext,
  frames: readonly GatewayFrame[],
  reply: (interaction: ContextInteraction) => unknown,
) {
  const got: ContextInteraction[] = [];
  const timer = setInterval(() => {
    for (const frame of frames) {
      if (frame.t !== 'INTERACTION_CREATE') continue;
      const interaction = frame.d as ContextInteraction;
      if (got.some((seen) => seen.id === interaction.id)) continue;
      got.push(interaction);
      void answer(ctx, interaction, reply(interaction));
    }
  }, 50);
  return {
    got,
    stop: () => {
      clearInterval(timer);
    },
  };
}

async function say(ctx: APIRequestContext, who: TestUser, channelId: string, content: string) {
  const response = await ctx.post(`${API}/api/v1/channels/${channelId}/messages`, {
    headers: { ...ORIGIN, cookie: who.cookie },
    data: { content, nonce: String(Math.random()) },
  });
  return ((await response.json()) as { id: string }).id;
}

async function composer(page: Page) {
  const field = page.getByRole('textbox', { name: 'Escribe un mensaje' });
  await field.click();
  return field;
}

test('right click › Apps on a person and a message, and who used what over the answers', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const ctx = await apiRequest.newContext();
  const luisCtx = await apiRequest.newContext();
  const { ana, luis, guildId, channelId, dice } = await stage(ctx, luisCtx);
  const messageId = await say(luisCtx, luis, channelId, 'Mañana jugamos a las diez.');
  const bot = await connectBot(dice.token);
  const replies = answering(ctx, bot.frames, (interaction) =>
    interaction.data.type === 2
      ? { type: 4, data: { content: 'Hola, Luis. Bienvenido.' } }
      : interaction.data.type === 3
        ? { type: 4, data: { content: 'Guardado para luego.', flags: 64 } }
        : { type: 4, data: { content: 'Ha salido un 4.' } },
  );

  try {
    const page = await (await browser.newContext()).newPage();
    await signIn(page, ana);
    await page.goto(`/servers/${guildId}/${channelId}`);
    const members = page.getByRole('complementary', { name: 'Miembros del servidor' });

    await test.step('a person’s right click › Apps: the user command, used on them', async () => {
      await members.getByRole('button', { name: /Luis/ }).click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'Aplicaciones' }).hover();
      const item = page.getByRole('menuitem', { name: 'Saludar' });
      await expect(item).toBeVisible();
      // Only the user commands there.
      await expect(page.getByRole('menuitem', { name: 'Guardar para luego' })).toHaveCount(0);
      await item.click();
      await expect.poll(() => replies.got.length).toBe(1);
      const used = replies.got[0];
      expect(used?.data).toMatchObject({ name: 'Saludar', type: 2, target_id: compat(luis.id) });
      const message = page.locator('article', { hasText: 'Hola, Luis. Bienvenido.' });
      await expect(message.locator('[data-command-use] p')).toHaveText('Ana usó «Saludar»');
    });

    await test.step('a message’s, with the keyboard: the message command, ephemeral', async () => {
      const message = page.locator(`article[data-message-id="${messageId}"]`);
      // From anything in the row (here, its actions bar's "Reply"), the menu key opens its menu.
      await message.hover();
      await message.getByRole('button', { name: 'Responder' }).focus();
      await page.keyboard.press('Shift+F10');
      await expect(page.getByRole('menuitem', { name: 'Copiar ID del mensaje' })).toBeVisible();
      const apps = page.getByRole('menuitem', { name: 'Aplicaciones' });
      await apps.focus();
      await page.keyboard.press('ArrowRight');
      await expect(page.getByRole('menuitem', { name: 'Guardar para luego' })).toBeFocused();
      await expect(page.getByRole('menuitem', { name: 'Saludar' })).toHaveCount(0);
      await page.keyboard.press('Enter');
      await expect.poll(() => replies.got.length).toBe(2);
      const used = replies.got[1];
      expect(used?.data).toMatchObject({
        name: 'Guardar para luego',
        type: 3,
        target_id: compat(messageId),
      });
      expect(Object.keys(used?.data.resolved?.messages ?? {})).toEqual([compat(messageId)]);
      const answer = page.locator('article', { hasText: 'Guardado para luego.' });
      await expect(answer).toContainText('Solo tú puedes ver esto.');
      await expect(answer.locator('[data-command-use] p')).toHaveText(
        'Ana usó «Guardar para luego»',
      );
    });

    await test.step('a slash command: who used it over the answer, and her name opens her profile', async () => {
      const field = await composer(page);
      // Enter right away: the list is cached (the menus asked for it) and the picker's chunk may
      // still be arriving; the Enter waits for it instead of sending "/dad" as text.
      await field.fill('/dad');
      await field.press('Enter');
      const editor = page.getByRole('group', { name: 'Usando /dado' });
      await expect(editor).toBeFocused();
      await page.keyboard.press('Enter');
      const message = page.locator('article', { hasText: 'Ha salido un 4.' });
      const line = message.locator('[data-command-use] p');
      await expect(line).toHaveText('Ana usó /dado');
      await line.getByRole('button', { name: 'Ana' }).click();
      await expect(page.getByRole('dialog').filter({ hasText: 'Ana' })).toBeVisible();
      await page.keyboard.press('Escape');
    });

    await test.step('in compact mode too', async () => {
      await ctx.patch(`${API}/api/v1/users/@me/settings`, {
        headers: { ...ORIGIN, cookie: ana.cookie },
        data: { density: 'compact' },
      });
      await page.reload();
      const message = page.locator('article', { hasText: 'Ha salido un 4.' });
      await expect(message.locator('[data-command-use] p')).toHaveText('Ana usó /dado');
      await expect(
        page
          .locator('article', { hasText: 'Hola, Luis. Bienvenido.' })
          .locator('[data-command-use] p'),
      ).toHaveText('Ana usó «Saludar»');
    });

    await test.step('no Apps where there are no bots: a DM between people', async () => {
      const dm = (await (
        await ctx.post(`${API}/api/v1/users/@me/channels`, {
          headers: { ...ORIGIN, cookie: ana.cookie },
          data: { recipientIds: [luis.id] },
        })
      ).json()) as { channelId: string };
      const dmMessage = await say(luisCtx, luis, dm.channelId, 'Te escribo por aquí.');
      await page.goto(`/messages/${dm.channelId}`);
      await page.locator(`article[data-message-id="${dmMessage}"]`).click({ button: 'right' });
      await expect(page.getByRole('menuitem', { name: 'Responder' })).toBeVisible();
      await expect(page.getByRole('menuitem', { name: 'Aplicaciones' })).toHaveCount(0);
    });
  } finally {
    replies.stop();
    bot.close();
    await ctx.dispose();
    await luisCtx.dispose();
  }
});

test('Integrations › a bot › Commands: a role stops seeing /dado, live', async ({ browser }) => {
  test.setTimeout(120_000);
  const ctx = await apiRequest.newContext();
  const luisCtx = await apiRequest.newContext();
  const { ana, luis, guildId, channelId, dice } = await stage(ctx, luisCtx);

  try {
    const luisPage = await (await browser.newContext()).newPage();
    await signIn(luisPage, luis);
    await luisPage.goto(`/servers/${guildId}/${channelId}`);
    const field = await composer(luisPage);
    const picker = luisPage.getByRole('listbox', { name: 'Comandos' });

    await test.step('Luis (Mods) sees /dado in the picker', async () => {
      await field.fill('/');
      await expect(picker.locator('[data-command="dado"]')).toBeVisible();
      await field.fill('');
      await expect(picker).toBeHidden();
    });

    const page = await (await browser.newContext()).newPage();
    await signIn(page, ana);
    await page.goto(`/servers/${guildId}/${channelId}`);
    const settings = page.getByRole('dialog');

    await test.step('Integrations › the bot › Commands: each one with its default', async () => {
      await page.getByRole('button', { name: 'Taller', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Ajustes del servidor' }).click();
      await settings.getByRole('tab', { name: 'Integraciones' }).click();
      await settings
        .locator(`[data-guild-bot="${dice.id}"]`)
        .getByRole('button', { name: `Comandos de ${dice.name}` })
        .click();
      const list = settings.locator(`[data-bot-commands="${dice.id}"]`);
      await expect(list).toContainText('Todos los comandos');
      await expect(list.locator('[data-command-row]')).toHaveCount(4);
      await expect(list).toContainText('/dado');
      await expect(list).toContainText('En el clic derecho de una persona, en Aplicaciones');
      await expect(list).toContainText('Por defecto: todo el mundo');
    });

    await test.step('/dado: Mods denied, saved; the row says it changed', async () => {
      await settings.getByRole('button', { name: 'Quién puede usar /dado' }).click();
      const editor = settings.locator('[data-command-permissions-editor]');
      await expect(editor).toContainText('Sin cambios: vale lo de por defecto.');
      await editor.getByRole('button', { name: 'Añadir un rol' }).click();
      await page.getByRole('menuitem', { name: '@Mods' }).click();
      const entry = editor.locator('[data-permission-entry]');
      await expect(entry).toContainText('@Mods');
      // A new entry allows; deny it.
      await expect(entry.getByRole('radio', { name: 'Permitir' })).toHaveAttribute(
        'aria-checked',
        'true',
      );
      await entry.getByRole('radio', { name: 'Denegar' }).click();
      await expect(editor).toContainText('1 / 100');
      await editor.getByRole('button', { name: 'Guardar los cambios' }).click();
      const row = settings.locator(`[data-bot-commands="${dice.id}"] [data-command-row]`, {
        hasText: '/dado',
      });
      await expect(row).toContainText('Cambiado');
    });

    await test.step('Luis’s picker loses it without reloading (APPLICATION_COMMANDS_UPDATE)', async () => {
      await field.fill('/');
      await expect(picker).toBeVisible();
      await expect(picker.locator('[data-command="dado"]')).toHaveCount(0);
    });

    await test.step('back to the default: he sees it again', async () => {
      await settings.getByRole('button', { name: 'Quién puede usar /dado' }).click();
      const editor = settings.locator('[data-command-permissions-editor]');
      await editor.getByRole('button', { name: 'Volver a lo de por defecto' }).click();
      await editor.getByRole('button', { name: 'Guardar los cambios' }).click();
      await expect(settings.locator(`[data-bot-commands="${dice.id}"]`)).not.toContainText(
        'Cambiado',
      );
      await field.fill('');
      await field.fill('/');
      await expect(picker.locator('[data-command="dado"]')).toBeVisible();
    });
  } finally {
    await ctx.dispose();
    await luisCtx.dispose();
  }
});
