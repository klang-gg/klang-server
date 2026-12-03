import { request as apiRequest, type Page } from '@playwright/test';

import { compat } from './utils/bots.js';
import {
  answer,
  commandsStage,
  connectBot,
  editOriginal,
  type GatewayFrame,
  type InteractionFrame,
} from './utils/commands.js';
import { expect, test } from './utils/test.js';
import { API, ORIGIN, createUser, signIn } from './utils/users.js';

/**
 * The bots' slash commands in the composer (Klang 0.0.26, docs/08, "El selector de comandos";
 * docs/12, B.8), against the real stack: two bots register their commands through `/api/v10`,
 * Ana opens the picker with `/`, fills the options (a number with its range, yes/no, a choice, a
 * person, the bot's suggestions) and sends; the bot gets `INTERACTION_CREATE` on the bots'
 * gateway and answers through its callback and its webhook routes, as a library does (U6): a
 * message after "thinking…", an ephemeral one, suggestions, and nothing at all (the timeout).
 */

/** The interactions the bot got, newest last. */
function interactionsOf(frames: readonly GatewayFrame[]): InteractionFrame[] {
  return frames
    .filter((frame) => frame.t === 'INTERACTION_CREATE')
    .map((frame) => frame.d as InteractionFrame);
}

/** What has to be there by now (the poll above waited for it). */
function present<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('missing');
  return value;
}

async function composer(page: Page) {
  const field = page.getByRole('textbox', { name: 'Escribe un mensaje' });
  await field.click();
  return field;
}

test('a bot’s command from the composer: pick it, fill it, send it and see what comes back', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const ctx = await apiRequest.newContext();
  const luisCtx = await apiRequest.newContext();
  const stage = await commandsStage(ctx, luisCtx);
  const { ana, dice, lumen, channelId, guildId } = stage;
  const bot = await connectBot(dice.token);
  const lumenBot = await connectBot(lumen.token);

  try {
    const page = await (await browser.newContext()).newPage();
    await signIn(page, ana);
    await page.goto(`/servers/${guildId}/${channelId}`);
    const field = await composer(page);
    const picker = page.getByRole('listbox', { name: 'Comandos' });
    const editor = page.getByRole('group', { name: 'Usando /dado' });

    await test.step('a / at the start opens the picker with both bots’ commands', async () => {
      await field.fill('/');
      await expect(picker).toBeVisible();
      for (const name of [
        'dado',
        'color',
        'saludar',
        'juego',
        'config avisos canal',
        'config ver',
      ]) {
        await expect(picker.locator(`[data-command="${name}"]`)).toBeVisible();
      }
      // Two apps: each row says whose it is.
      await expect(picker.locator('[data-command="juego"]')).toContainText(lumen.name);
      // A required file can't be sent yet: it shows, unusable, and says why.
      const upload = picker.locator('[data-command="subir"]');
      await upload.scrollIntoViewIfNeeded();
      await expect(upload).toHaveAttribute('aria-disabled', 'true');
      await expect(upload).toContainText('Pide un fichero');
    });

    await test.step('it filters as you type, Escape closes it and a / mid-sentence is text', async () => {
      await field.pressSequentially('dad');
      await expect(picker.getByRole('option')).toHaveCount(1);
      await field.press('Escape');
      await expect(picker).toBeHidden();
      await field.fill('mira /dado');
      await expect(picker).toBeHidden();
      await field.fill('/dad');
      await expect(picker).toBeVisible();
    });

    await test.step('Enter picks it: the chip and the required field, with its limits checked', async () => {
      await field.press('Enter');
      await expect(editor).toBeVisible();
      const sides = editor.getByRole('textbox', { name: 'caras (obligatoria)' });
      await expect(sides).toBeFocused();
      await expect(page.locator('[data-command-panel]')).toContainText(
        'Un número entero entre 2 y 100',
      );
      await sides.fill('500');
      await sides.press('Enter');
      await expect(page.getByRole('alert')).toContainText('«caras» tiene que estar entre 2 y 100.');
      expect(interactionsOf(bot.frames)).toHaveLength(0);
      await sides.fill('6');
      await expect(page.getByRole('alert')).toBeHidden();
    });

    await test.step('an optional option is added, and yes/no is chosen from its list', async () => {
      await editor.getByRole('button', { name: 'Añadir secreto' }).click();
      const secret = editor.getByRole('combobox', { name: 'secreto (opcional)' });
      await expect(secret).toBeFocused();
      const choices = page.getByRole('listbox', { name: 'Opciones de secreto' });
      await expect(choices.getByRole('option')).toHaveText(['Sí', 'No']);
      await secret.press('Enter');
      await expect(secret).toHaveValue('Sí');
    });

    await test.step('Enter sends it: "Sending…" at once, the bot gets it and thinks', async () => {
      await page.keyboard.press('Enter');
      await expect(editor).toBeHidden();
      await expect(field).toBeVisible();
      const row = page.locator('[data-interaction-row]');
      await expect(row).toContainText('Enviando /dado…');
      await expect.poll(() => interactionsOf(bot.frames).length).toBe(1);
      const interaction = present(interactionsOf(bot.frames)[0]);
      expect(interaction.type).toBe(2);
      expect(interaction.data.name).toBe('dado');
      expect(interaction.data.options).toEqual([
        { name: 'caras', type: 4, value: 6 },
        { name: 'secreto', type: 5, value: true },
      ]);

      // "Thinking…" (callback 5), then the answer edits @original: it takes the row's place.
      await answer(ctx, interaction, { type: 5 });
      await expect(row).toContainText(`${dice.name} está pensando…`);
      await editOriginal(ctx, dice, interaction, { content: 'Ha salido un 4.' });
      const message = page.locator('article', { hasText: 'Ha salido un 4.' });
      await expect(message).toBeVisible();
      await expect(message).toContainText(dice.name);
      await expect(row).toHaveCount(0);
    });

    await test.step('a bot that doesn’t answer: the app didn’t respond, dismissible', async () => {
      await field.fill('/dad');
      await field.press('Enter');
      await page.keyboard.type('3');
      await page.keyboard.press('Enter');
      const row = page.locator('[data-interaction-row]');
      await expect(row).toContainText('Enviando /dado…');
      await expect(row).toContainText('La aplicación no ha respondido.', { timeout: 10_000 });
      await row.getByRole('button', { name: 'Descartar' }).click();
      await expect(row).toHaveCount(0);
    });

    await test.step('a choice from the list, and the answer as an ephemeral message', async () => {
      const before = interactionsOf(bot.frames).length;
      await field.fill('/col');
      await field.press('Tab');
      const color = page.getByRole('group', { name: 'Usando /color' });
      const which = color.getByRole('combobox', { name: 'cual (obligatoria)' });
      await expect(which).toBeFocused();
      await which.pressSequentially('ver');
      await expect(
        page.getByRole('listbox', { name: 'Opciones de cual' }).getByRole('option'),
      ).toHaveText(['Verde']);
      await which.press('Enter');
      await expect(which).toHaveValue('Verde');
      await which.press('Enter');
      await expect.poll(() => interactionsOf(bot.frames).length).toBe(before + 1);
      const interaction = present(interactionsOf(bot.frames).at(-1));
      expect(interaction.data.options).toEqual([{ name: 'cual', type: 3, value: 'green' }]);
      await answer(ctx, interaction, {
        type: 4,
        data: { content: 'Tu nombre ya es verde.', flags: 64 },
      });
      const message = page.locator('article', { hasText: 'Tu nombre ya es verde.' });
      await expect(message).toContainText('Solo tú puedes ver esto.');
      await expect(page.locator('[data-interaction-row]')).toHaveCount(0);
      // Nothing to do to it but dismiss it: no actions bar, no reactions.
      await message.hover();
      await expect(message.getByRole('button', { name: 'Responder' })).toHaveCount(0);
      await message.getByRole('button', { name: 'Descartar este mensaje' }).click();
      await expect(message).toHaveCount(0);
    });

    await test.step('a person, with the mentions’ search, answered right away', async () => {
      const before = interactionsOf(bot.frames).length;
      await field.fill('/salu');
      await field.press('Enter');
      const greet = page.getByRole('group', { name: 'Usando /saludar' });
      const who = greet.getByRole('combobox', { name: 'persona (obligatoria)' });
      await who.pressSequentially('Lu');
      const people = page.getByRole('listbox', { name: 'Opciones de persona' });
      await expect(people.getByRole('option', { name: /Luis/ })).toBeVisible();
      await who.press('Enter');
      await expect(who).toHaveValue('@Luis');
      await who.press('Enter');
      await expect.poll(() => interactionsOf(bot.frames).length).toBe(before + 1);
      const interaction = present(interactionsOf(bot.frames).at(-1));
      expect(interaction.data.options).toEqual([
        { name: 'persona', type: 6, value: compat(stage.luis.id) },
      ]);
      expect(Object.keys(interaction.data.resolved?.users ?? {})).toEqual([compat(stage.luis.id)]);
      await answer(ctx, interaction, { type: 4, data: { content: '¡Hola, Luis!' } });
      await expect(page.locator('article', { hasText: '¡Hola, Luis!' })).toBeVisible();
      await expect(page.locator('[data-interaction-row]')).toHaveCount(0);
    });

    await test.step('the bot’s suggestions while typing, one request per pause', async () => {
      await field.fill('/jue');
      await field.press('Enter');
      const game = page
        .getByRole('group', { name: 'Usando /juego' })
        .getByRole('combobox', { name: 'nombre (obligatoria)' });
      await game.pressSequentially('zel', { delay: 30 });
      const suggestionsFor = (typed: string) =>
        interactionsOf(lumenBot.frames).filter(
          (item) => item.type === 4 && item.data.options?.[0]?.value === typed,
        );
      await expect.poll(() => suggestionsFor('zel').length).toBe(1);
      // One request per pause, not one per key.
      expect(
        interactionsOf(lumenBot.frames).filter((item) => item.type === 4).length,
      ).toBeLessThanOrEqual(2);
      const typed = present(suggestionsFor('zel')[0]);
      expect(typed.data.options).toEqual([
        { name: 'nombre', type: 3, value: 'zel', focused: true },
      ]);
      await answer(ctx, typed, {
        type: 8,
        data: {
          choices: [
            { name: 'The Legend of Zelda', value: 'zelda-1' },
            { name: 'Zelda: Breath of the Wild', value: 'botw' },
          ],
        },
      });
      const suggestions = page.getByRole('listbox', { name: 'Opciones de nombre' });
      await expect(suggestions.getByRole('option')).toHaveText([
        'The Legend of Zelda',
        'Zelda: Breath of the Wild',
      ]);
      await game.press('ArrowDown');
      await game.press('Enter');
      await expect(game).toHaveValue('Zelda: Breath of the Wild');
      await game.press('Enter');
      await expect
        .poll(() => interactionsOf(lumenBot.frames).filter((item) => item.type === 2).length)
        .toBe(1);
      const used = present(interactionsOf(lumenBot.frames).find((item) => item.type === 2));
      expect(used.data.options).toEqual([{ name: 'nombre', type: 3, value: 'botw' }]);
      await answer(ctx, used, { type: 4, data: { content: 'Breath of the Wild, 2017.' } });
      await expect(page.locator('article', { hasText: 'Breath of the Wild, 2017.' })).toBeVisible();
    });

    await test.step('Backspace on the empty first field goes back to the text', async () => {
      await field.fill('/config v');
      await field.press('Enter');
      const config = page.getByRole('group', { name: 'Usando /config ver' });
      await expect(config).toBeFocused();
      await page.keyboard.press('Backspace');
      await expect(field).toHaveValue('/config ver');
      await expect(picker).toBeVisible();
      await field.fill('');
    });
  } finally {
    bot.close();
    lumenBot.close();
    await ctx.dispose();
    await luisCtx.dispose();
  }
});

test('no picker where there are no commands: a DM between people', async ({ browser }) => {
  const ctx = await apiRequest.newContext();
  const ana = await createUser(ctx, 'Ana');
  const luisCtx = await apiRequest.newContext();
  const luis = await createUser(luisCtx, 'Luis');
  const dm = (await (
    await ctx.post(`${API}/api/v1/users/@me/channels`, {
      headers: { ...ORIGIN, cookie: ana.cookie },
      data: { recipientIds: [luis.id] },
    })
  ).json()) as { channelId: string };
  const page = await (await browser.newContext()).newPage();
  let asked = false;
  page.on('request', (sent) => {
    if (/\/api\/v1\/channels\/\d+\/commands/.test(sent.url())) asked = true;
  });
  await signIn(page, ana);
  await page.goto(`/messages/${dm.channelId}`);
  const field = await composer(page);
  await field.fill('/');
  await page.waitForTimeout(300);
  await expect(page.getByRole('listbox', { name: 'Comandos' })).toHaveCount(0);
  expect(asked).toBe(false);
  await ctx.dispose();
  await luisCtx.dispose();
});
