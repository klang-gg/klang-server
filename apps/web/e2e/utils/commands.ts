import type { APIRequestContext } from '@playwright/test';

import { compat } from './bots.js';
import { sql } from './staff.js';
import { API, ORIGIN, createUser, type TestUser } from './users.js';

/**
 * The bots' commands from the outside (Klang 0.0.26, docs/12, 12.4): a developer of the beta, a
 * bot installed in a server, its commands registered through `/api/v10` as a library does, the
 * bot connected to the stack's bot gateway, answering through its callback and its webhook
 * routes, as a library does.
 */

const PASSWORD = 'a-long-enough-password';

/** The stack's bot gateway: the API's port plus two (3003 next to 3001), or `E2E_BOT_GATEWAY_URL`. */
export const BOT_GATEWAY =
  process.env['E2E_BOT_GATEWAY_URL'] ??
  (() => {
    const url = new URL(API);
    return `ws://${url.hostname}:${String(Number(url.port) + 2)}/?v=10&encoding=json`;
  })();

/** A registered person on the developers' beta, with the terms accepted. */
export async function developer(context: APIRequestContext, name: string): Promise<TestUser> {
  const person = await createUser(context, name);
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  await context.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: person.cookie },
    data: {
      username: `dev${suffix}`,
      displayName: name,
      email: `dev${suffix}@example.com`,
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

export interface InstalledBot {
  /** The application's internal id (also its bot user's). */
  readonly id: string;
  readonly compatId: string;
  readonly token: string;
  readonly name: string;
}

/** A new application of `owner`, installed in the server with the usual permissions. */
export async function installBot(
  context: APIRequestContext,
  owner: TestUser,
  guildId: string,
  name: string,
): Promise<InstalledBot> {
  const created = (await (
    await context.post(`${API}/api/v1/applications`, {
      headers: { ...ORIGIN, cookie: owner.cookie },
      data: { name },
    })
  ).json()) as { application: { id: string; compatId: string }; token: string };
  const installed = await context.post(`${API}/api/v1/oauth2/authorize`, {
    headers: { ...ORIGIN, cookie: owner.cookie },
    data: {
      clientId: created.application.compatId,
      guildId,
      permissions: String((1n << 10n) | (1n << 11n)),
      scope: 'bot',
    },
  });
  if (!installed.ok()) throw new Error(`install ${String(installed.status())}`);
  return {
    id: created.application.id,
    compatId: created.application.compatId,
    token: created.token,
    name,
  };
}

/** The server's commands of a bot, all at once, as libraries do when they start (`PUT`). */
export async function registerCommands(
  context: APIRequestContext,
  bot: InstalledBot,
  guildId: string,
  commands: readonly unknown[],
): Promise<void> {
  const response = await context.put(
    `${API}/api/v10/applications/${bot.compatId}/guilds/${compat(guildId)}/commands`,
    {
      headers: { authorization: `Bot ${bot.token}`, 'content-type': 'application/json' },
      data: commands,
    },
  );
  if (!response.ok()) {
    throw new Error(`register ${String(response.status())}: ${await response.text()}`);
  }
}

/** The interaction a bot gets (`INTERACTION_CREATE`), what this test reads of it. */
export interface InteractionFrame {
  readonly id: string;
  readonly token: string;
  readonly type: number;
  readonly data: {
    readonly name: string;
    readonly options?: { name: string; value?: unknown; focused?: boolean; options?: unknown }[];
    readonly resolved?: { users?: Record<string, unknown> };
  };
}

/** The bot answers an interaction (`POST /interactions/{id}/{token}/callback`), as a library does. */
export async function answer(
  context: APIRequestContext,
  interaction: InteractionFrame,
  body: unknown,
): Promise<void> {
  const response = await context.post(
    `${API}/api/v10/interactions/${interaction.id}/${interaction.token}/callback`,
    { headers: { 'content-type': 'application/json' }, data: body },
  );
  if (!response.ok()) {
    throw new Error(`callback ${String(response.status())}: ${await response.text()}`);
  }
}

/** After "thinking…", the bot writes its answer (`PATCH …/messages/@original`). */
export async function editOriginal(
  context: APIRequestContext,
  bot: InstalledBot,
  interaction: InteractionFrame,
  body: unknown,
): Promise<void> {
  const response = await context.patch(
    `${API}/api/v10/webhooks/${bot.compatId}/${interaction.token}/messages/@original`,
    { headers: { 'content-type': 'application/json' }, data: body },
  );
  if (!response.ok()) {
    throw new Error(`@original ${String(response.status())}: ${await response.text()}`);
  }
}

export interface GatewayFrame {
  readonly op: number;
  readonly t?: string | null;
  readonly d?: unknown;
}

/** A bot connected to the stack's bot gateway (no intents needed for interactions). */
export async function connectBot(
  token: string,
): Promise<{ readonly frames: GatewayFrame[]; readonly close: () => void }> {
  const frames: GatewayFrame[] = [];
  const socket = new WebSocket(BOT_GATEWAY);
  socket.addEventListener('message', (event) => {
    frames.push(JSON.parse(String((event as { data: unknown }).data)) as GatewayFrame);
  });
  const until = async (check: () => boolean): Promise<void> => {
    for (let attempt = 0; attempt < 100 && !check(); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!check()) throw new Error('The bot gateway did not answer.');
  };
  await until(() => frames.some((frame) => frame.op === 10));
  socket.send(
    JSON.stringify({
      op: 2,
      d: { token, intents: 1, properties: { os: 'linux', browser: 'e2e', device: 'e2e' } },
    }),
  );
  await until(() => frames.some((frame) => frame.t === 'READY'));
  return {
    frames,
    close: () => {
      socket.close();
    },
  };
}

// --- The stage of the commands e2e -----------------------------------------------------------

export const DICE_COMMANDS = [
  {
    name: 'dado',
    description: 'Tira un dado',
    options: [
      {
        type: 4,
        name: 'caras',
        description: 'Cuántas caras tiene',
        required: true,
        min_value: 2,
        max_value: 100,
      },
      { type: 5, name: 'secreto', description: 'Que solo lo veas tú' },
      { type: 3, name: 'motivo', description: 'Para qué lo tiras', max_length: 50 },
    ],
  },
  {
    name: 'color',
    description: 'Elige un color para tu nombre',
    options: [
      {
        type: 3,
        name: 'cual',
        description: 'El color',
        required: true,
        choices: [
          { name: 'Rojo', value: 'red' },
          { name: 'Verde', value: 'green' },
          { name: 'Azul', value: 'blue' },
        ],
      },
    ],
  },
  {
    name: 'saludar',
    description: 'Saluda a alguien del servidor',
    options: [
      { type: 6, name: 'persona', description: 'A quién', required: true },
      { type: 7, name: 'canal', description: 'Dónde', channel_types: [0] },
    ],
  },
  {
    name: 'subir',
    description: 'Sube un fichero al bot',
    options: [{ type: 11, name: 'fichero', description: 'El fichero', required: true }],
  },
];

export const LUMEN_COMMANDS = [
  {
    name: 'juego',
    description: 'Busca un juego',
    options: [
      { type: 3, name: 'nombre', description: 'El juego', required: true, autocomplete: true },
    ],
  },
  {
    name: 'config',
    description: 'Los ajustes de Lumen',
    options: [
      {
        type: 2,
        name: 'avisos',
        description: 'Los avisos',
        options: [
          {
            type: 1,
            name: 'canal',
            description: 'Dónde avisar',
            options: [{ type: 7, name: 'destino', description: 'El canal', required: true }],
          },
        ],
      },
      { type: 1, name: 'ver', description: 'Ver los ajustes' },
    ],
  },
];

export interface CommandsStage {
  readonly ana: TestUser;
  readonly luis: TestUser;
  readonly guildId: string;
  readonly channelId: string;
  readonly dice: InstalledBot;
  readonly lumen: InstalledBot;
}

/** Ana's server with Luis in it and the two bots, each with its commands. */
export async function commandsStage(
  ctx: APIRequestContext,
  luisCtx: APIRequestContext,
): Promise<CommandsStage> {
  const ana = await developer(ctx, 'Ana');
  const luis = await createUser(luisCtx, 'Luis');
  const server = (await (
    await ctx.post(`${API}/api/v1/guilds`, {
      headers: { ...ORIGIN, cookie: ana.cookie },
      data: { name: 'Laboratorio' },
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
  const suffix = Math.random().toString(36).slice(2, 5);
  const dice = await installBot(ctx, ana, server.id, `Dado ${suffix}`);
  const lumen = await installBot(ctx, ana, server.id, `Lumen ${suffix}`);
  await registerCommands(ctx, dice, server.id, DICE_COMMANDS);
  await registerCommands(ctx, lumen, server.id, LUMEN_COMMANDS);
  return { ana, luis, guildId: server.id, channelId, dice, lumen };
}
