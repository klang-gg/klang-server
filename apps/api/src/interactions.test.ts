import { schema, eq, and } from '@klang/db';
import {
  COMMAND_CHANNEL_TYPE,
  CommandOptionType as T,
  DEVELOPER_TERMS_VERSION,
  DiscordPermission,
  ErrorCode,
  Permission,
  fromAnyId,
  generate,
  interactionsChannel,
  toCompatId,
  type ChannelCommands,
  type CommandOption,
  type CreatedApplication,
  type GuildBot,
  type Message,
} from '@klang/shared';
import {
  COMMANDS_INVALIDATION_CHANNEL,
  hashInteractionToken,
  interactionKey,
  interactionTokenKey,
  parseInteractionRecord,
} from '@klang/shared/server-only';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * Using a bot's command (Klang 0.0.26, U3; docs/12, 12.4; docs/04, "Comandos de apps") against
 * the API of the `.env`: who sees which commands in a channel (`USE_APPLICATION_COMMANDS`,
 * `default_member_permissions`, the command permissions by role and channel, the bot's view, a
 * suspended or removed bot, the DM with the bot), and creating interactions (the values, a stale
 * version, the record in Valkey, the interaction the bot gets on `app:{id}:interactions` with
 * its `resolved` and compatible ids). The commands are written in the table directly (U2 builds
 * the routes), with the invalidation U2 publishes.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const PASSWORD = 'a-long-enough-password';

type Json = Record<string, unknown>;

interface User {
  readonly cookie: string;
  readonly id: string;
}
interface Answer<T> {
  readonly status: number;
  readonly headers: Headers;
  readonly body: T;
}

const compat = (id: string | bigint): string => toCompatId(BigInt(id)).toString();
const internal = (id: unknown): string => String(fromAnyId(BigInt(String(id))));

async function createUser(): Promise<User> {
  const signUp = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json' },
    body: '{}',
  });
  if (!signUp.ok) throw new Error(`Could not create the user (HTTP ${String(signUp.status)}).`);
  const cookie = signUp.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
  };
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username: `i${suffix}`,
      displayName: 'Commands tester',
      email: `i${suffix}@example.com`,
      password: PASSWORD,
    }),
  });
  if (!registration.ok) throw new Error(`Could not register (${String(registration.status)}).`);
  return { cookie, id: me.id };
}

function as(user: User, language = 'es-ES') {
  return async <T = Json>(method: string, path: string, body?: unknown): Promise<Answer<T>> => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        ...WEB,
        cookie: user.cookie,
        'accept-language': language,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      body: (text === '' ? null : JSON.parse(text)) as T,
    };
  };
}

async function asBot(token: string, method: string, path: string, body?: unknown) {
  const response = await fetch(`${API}/api/v10${path}`, {
    method,
    headers: {
      authorization: `Bot ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: (await response.json()) as Json };
}

/** The commands of the tests, as `application_commands` keeps them. */
interface CommandSeed {
  readonly name: string;
  readonly type?: 1 | 2 | 3;
  readonly guildId?: bigint | null;
  readonly description?: string;
  readonly options?: CommandOption[];
  readonly defaultMemberPermissions?: bigint | null;
  readonly contexts?: number[] | null;
  readonly nsfw?: boolean;
  readonly nameLocalizations?: Record<string, string> | null;
  readonly descriptionLocalizations?: Record<string, string> | null;
}

async function insertCommand(applicationId: string, seed: CommandSeed): Promise<string> {
  const id = generate();
  await db.insert(schema.applicationCommands).values({
    id,
    applicationId: BigInt(applicationId),
    guildId: seed.guildId ?? null,
    type: seed.type ?? 1,
    name: seed.name,
    description:
      seed.type === undefined || seed.type === 1 ? (seed.description ?? 'A command') : '',
    nameLocalizations: seed.nameLocalizations ?? null,
    descriptionLocalizations: seed.descriptionLocalizations ?? null,
    options: seed.options ?? [],
    defaultMemberPermissions: seed.defaultMemberPermissions ?? null,
    contexts: seed.contexts ?? null,
    nsfw: seed.nsfw ?? false,
    version: generate(),
  });
  return id.toString();
}

/** What U2 publishes after changing commands; the API listening drops its catalogue. */
async function commandsChanged(scope: { guildId?: string; applicationId?: string }) {
  await valkey.publish(COMMANDS_INVALIDATION_CHANNEL, JSON.stringify(scope));
  await new Promise((resolve) => setTimeout(resolve, 100));
}

const DICE_OPTIONS: CommandOption[] = [
  {
    type: T.INTEGER,
    name: 'caras',
    nameLocalizations: { 'en-US': 'sides' },
    description: 'Cuántas caras',
    descriptionLocalizations: { 'en-US': 'How many sides' },
    required: true,
    minValue: 2,
    maxValue: 100,
  },
];

const INFO_OPTIONS: CommandOption[] = [
  { type: T.USER, name: 'quien', description: 'Alguien' },
  { type: T.ROLE, name: 'rol', description: 'Un rol' },
  { type: T.MENTIONABLE, name: 'algo', description: 'Algo' },
  {
    type: T.CHANNEL,
    name: 'donde',
    description: 'Un canal',
    channelTypes: [COMMAND_CHANNEL_TYPE.text],
  },
];

describe('bot commands for people: the list and the interactions', () => {
  let ana: User;
  let luis: User;
  let carla: User;
  let asAna: ReturnType<typeof as>;
  let asLuis: ReturnType<typeof as>;
  let asCarla: ReturnType<typeof as>;
  let server: string;
  let general: string;
  let quiet: string;
  let blind: string;
  let noCommands: string;
  let everyoneRole: string;
  let mods: string;
  let botId: string;
  let token: string;
  let managedRole: string;
  const commands: Record<string, string> = {};
  let listener: Valkey;
  const delivered: Json[] = [];

  async function clearLimits(): Promise<void> {
    const keys = [ana, luis, carla].flatMap((user) => [
      `rl:global:${user.id}`,
      `rl:interaction:${user.id}`,
      `rl:interaction-autocomplete:${user.id}`,
      `rl:channel-commands:${user.id}`,
      `rl:message:${general}:${user.id}`,
    ]);
    await valkey.del(...keys);
  }

  async function list(who: ReturnType<typeof as>, channel: string): Promise<ChannelCommands> {
    const answer = await who<ChannelCommands>('GET', `/api/v1/channels/${channel}/commands`);
    expect(answer.status).toBe(200);
    return answer.body;
  }

  async function names(who: ReturnType<typeof as>, channel: string): Promise<string[]> {
    return (await list(who, channel)).commands.map((command) => command.name).sort();
  }

  async function versionOf(id: string): Promise<string> {
    const [row] = await db
      .select({ version: schema.applicationCommands.version })
      .from(schema.applicationCommands)
      .where(eq(schema.applicationCommands.id, BigInt(id)))
      .limit(1);
    return row?.version.toString() ?? '';
  }

  async function use(
    who: ReturnType<typeof as>,
    command: string,
    body: Json & { channelId: string },
  ): Promise<Answer<Json>> {
    return who('POST', '/api/v1/interactions', {
      kind: 'command',
      commandId: commands[command],
      commandVersion: await versionOf(commands[command] ?? '0'),
      ...body,
    });
  }

  /** The interaction the bot got on its Valkey channel, by id. */
  async function deliveredOf(id: string): Promise<Json> {
    await expect
      .poll(() => delivered.find((d) => d['id'] === compat(id)), { timeout: 2000 })
      .toBeTruthy();
    return delivered.find((d) => d['id'] === compat(id)) ?? {};
  }

  beforeAll(async () => {
    [ana, luis, carla] = await Promise.all([createUser(), createUser(), createUser()]);
    asAna = as(ana);
    asLuis = as(luis);
    asCarla = as(carla, 'en-US');
    await db
      .insert(schema.botDevelopers)
      .values({ userId: BigInt(ana.id) })
      .onConflictDoNothing();

    const guild = await asAna<{
      id: string;
      channels: { id: string; type: string }[];
      roles: { id: string; isEveryone: boolean }[];
    }>('POST', '/api/v1/guilds', { name: 'Dice' });
    server = guild.body.id;
    general = guild.body.channels.find((c) => c.type === 'text')?.id ?? '';
    everyoneRole = guild.body.roles.find((role) => role.isEveryone)?.id ?? '';
    const invite = await asAna<{ code: string }>('POST', `/api/v1/channels/${general}/invites`, {});
    expect((await asLuis('POST', `/api/v1/invites/${invite.body.code}`)).status).toBe(200);
    expect((await asCarla('POST', `/api/v1/invites/${invite.body.code}`)).status).toBe(200);
    const channel = async (name: string) =>
      (
        await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/channels`, {
          type: 'text',
          name,
        })
      ).body.id;
    quiet = await channel('quiet');
    blind = await channel('blind');
    noCommands = await channel('no-commands');
    mods = (
      await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/roles`, {
        name: 'Mods',
        permissions: '0',
      })
    ).body.id;
    expect(
      (await asAna('PUT', `/api/v1/guilds/${server}/members/${carla.id}/roles/${mods}`)).status,
    ).toBe(204);
    // No commands for anyone there: USE_APPLICATION_COMMANDS denied to @everyone.
    expect(
      (
        await asAna('PUT', `/api/v1/channels/${noCommands}/permissions/${everyoneRole}`, {
          targetType: 'role',
          allow: '0',
          deny: String(Permission.USE_APPLICATION_COMMANDS),
        })
      ).status,
    ).toBe(204);

    const created = await asAna<CreatedApplication>('POST', '/api/v1/applications', {
      name: 'Dado',
      acceptTermsVersion: DEVELOPER_TERMS_VERSION,
    });
    expect(created.status).toBe(201);
    botId = created.body.application.id;
    token = created.body.token;
    const installed = await asAna<GuildBot>('POST', '/api/v1/oauth2/authorize', {
      clientId: created.body.application.compatId,
      guildId: server,
      permissions: String(
        DiscordPermission.VIEW_CHANNEL |
          DiscordPermission.SEND_MESSAGES |
          DiscordPermission.READ_MESSAGE_HISTORY,
      ),
    });
    expect(installed.status).toBe(201);
    managedRole = installed.body.roleId ?? '';
    // The bot doesn't see #blind.
    expect(
      (
        await asAna('PUT', `/api/v1/channels/${blind}/permissions/${managedRole}`, {
          targetType: 'role',
          allow: '0',
          deny: String(Permission.VIEW_CHANNEL),
        })
      ).status,
    ).toBe(204);

    commands['dado'] = await insertCommand(botId, {
      name: 'dado',
      description: 'Tira un dado',
      descriptionLocalizations: { 'en-US': 'Roll a die' },
      nameLocalizations: { 'en-US': 'dice' },
      options: DICE_OPTIONS,
    });
    commands['info'] = await insertCommand(botId, { name: 'info', options: INFO_OPTIONS });
    commands['buscar'] = await insertCommand(botId, {
      name: 'buscar',
      options: [{ type: T.STRING, name: 'texto', description: 'Texto', autocomplete: true }],
    });
    commands['admin'] = await insertCommand(botId, {
      name: 'admin',
      guildId: BigInt(server),
      defaultMemberPermissions: Permission.MANAGE_GUILD,
    });
    commands['solo-dm'] = await insertCommand(botId, { name: 'solo-dm', contexts: [1] });
    commands['adultos'] = await insertCommand(botId, { name: 'adultos', nsfw: true });
    commands['Saludar'] = await insertCommand(botId, { name: 'Saludar', type: 2 });
    commands['Citar'] = await insertCommand(botId, { name: 'Citar', type: 3 });
    await commandsChanged({ applicationId: botId });

    listener = new Valkey(process.env['VALKEY_URL'] ?? '');
    listener.on('message', (_channel: string, raw: string) => {
      delivered.push((JSON.parse(raw) as { d: Json }).d);
    });
    await listener.subscribe(interactionsChannel(botId));
    await clearLimits();
  }, 60_000);

  beforeEach(clearLimits);

  afterAll(async () => {
    await clearLimits();
    await listener.quit();
    await sql.end();
    valkey.disconnect();
  });

  describe('GET /channels/:id/commands', () => {
    it('lists what a member can use, in their language, each application once', async () => {
      const answer = await list(asCarla, general);
      expect(answer.applications).toEqual([{ id: botId, name: 'Dado', iconUrl: null }]);
      expect(answer.commands.map((c) => c.name).sort()).toEqual(
        ['Citar', 'Saludar', 'buscar', 'dado', 'info'].sort(),
      );
      const dice = answer.commands.find((c) => c.name === 'dado');
      expect(dice).toMatchObject({
        displayName: 'dice',
        description: 'Roll a die',
        guildId: null,
        applicationId: botId,
        type: 1,
      });
      expect(dice?.options[0]).toMatchObject({
        name: 'caras',
        displayName: 'sides',
        required: true,
      });
      // The same command for a person reading Spanish: the default texts.
      const spanish = (await list(asLuis, general)).commands.find((c) => c.name === 'dado');
      expect(spanish).toMatchObject({ displayName: 'dado', description: 'Tira un dado' });
    });

    it('default_member_permissions: the server’s own /admin only for whoever manages it (the owner)', async () => {
      expect(await names(asLuis, general)).not.toContain('admin');
      expect(await names(asAna, general)).toContain('admin');
    });

    it('a command only for DMs and an age-restricted one don’t show in a normal channel', async () => {
      const shown = await names(asAna, general);
      expect(shown).not.toContain('solo-dm');
      expect(shown).not.toContain('adultos');
    });

    it('USE_APPLICATION_COMMANDS denied by an overwrite: nothing, and using one is a 403', async () => {
      expect(await names(asLuis, noCommands)).toEqual([]);
      const used = await use(asLuis, 'dado', {
        channelId: noCommands,
        options: [{ name: 'caras', value: 6 }],
      });
      expect(used.status).toBe(403);
      expect(used.body['code']).toBe(ErrorCode.MISSING_PERMISSIONS);
    });

    it('a channel the bot doesn’t see: nothing, and using one is a 404', async () => {
      expect(await names(asLuis, blind)).toEqual([]);
      const used = await use(asLuis, 'dado', {
        channelId: blind,
        options: [{ name: 'caras', value: 6 }],
      });
      expect(used.status).toBe(404);
      expect(used.body['code']).toBe(ErrorCode.UNKNOWN_COMMAND);
    });

    it('command permissions by role and by channel, with Discord’s precedence', async () => {
      const rows = [
        // /dado not for the Mods; the whole app not in #quiet; but /info yes in #quiet.
        { commandId: commands['dado'], targetId: mods, targetType: 'role', allowed: false },
        { commandId: botId, targetId: quiet, targetType: 'channel', allowed: false },
        { commandId: commands['info'], targetId: quiet, targetType: 'channel', allowed: true },
        // /admin opened to the Mods, though it asks for MANAGE_GUILD.
        { commandId: commands['admin'], targetId: mods, targetType: 'role', allowed: true },
      ] as const;
      await db.insert(schema.applicationCommandPermissions).values(
        rows.map((row) => ({
          guildId: BigInt(server),
          applicationId: BigInt(botId),
          commandId: BigInt(row.commandId ?? '0'),
          targetId: BigInt(row.targetId),
          targetType: row.targetType,
          allowed: row.allowed,
        })),
      );
      await commandsChanged({ guildId: server });
      try {
        expect(await names(asCarla, general)).not.toContain('dado');
        expect(await names(asCarla, general)).toContain('admin');
        expect(await names(asLuis, general)).toContain('dado');
        expect(await names(asLuis, general)).not.toContain('admin');
        expect(await names(asLuis, quiet)).toEqual(['info']);
        // Administrators (the owner) skip them all.
        expect(await names(asAna, quiet)).toContain('dado');
        const used = await use(asCarla, 'dado', {
          channelId: general,
          options: [{ name: 'caras', value: 6 }],
        });
        expect(used.status).toBe(403);
        expect(used.body['code']).toBe(ErrorCode.MISSING_PERMISSIONS);
      } finally {
        await db
          .delete(schema.applicationCommandPermissions)
          .where(eq(schema.applicationCommandPermissions.guildId, BigInt(server)));
        // U8's function, as its routes will call it.
        await commandsChanged({ guildId: server });
      }
      expect(await names(asCarla, general)).toContain('dado');
    });

    it('a suspended application: its commands go at once, and come back when it’s lifted', async () => {
      await db
        .update(schema.applications)
        .set({ suspendedAt: new Date(), suspensionReason: 'spam' })
        .where(eq(schema.applications.id, BigInt(botId)));
      await commandsChanged({ applicationId: botId });
      try {
        expect(await names(asLuis, general)).toEqual([]);
        const used = await use(asLuis, 'dado', {
          channelId: general,
          options: [{ name: 'caras', value: 6 }],
        });
        expect(used.status).toBe(404);
        expect(used.body['code']).toBe(ErrorCode.UNKNOWN_COMMAND);
      } finally {
        await db
          .update(schema.applications)
          .set({ suspendedAt: null, suspensionReason: null })
          .where(eq(schema.applications.id, BigInt(botId)));
        await commandsChanged({ applicationId: botId });
      }
      expect(await names(asLuis, general)).toContain('dado');
    });

    it('a bot removed from the server: its commands go with it (the removal announces it)', async () => {
      const other = await asAna<CreatedApplication>('POST', '/api/v1/applications', {
        name: 'Otro',
      });
      expect(other.status).toBe(201);
      const otherId = other.body.application.id;
      await insertCommand(otherId, { name: 'hola' });
      await asAna('POST', '/api/v1/oauth2/authorize', {
        clientId: other.body.application.compatId,
        guildId: server,
        permissions: String(DiscordPermission.VIEW_CHANNEL),
      });
      // Installing announces it: no manual invalidation.
      expect(await names(asLuis, general)).toContain('hola');
      expect((await asAna('DELETE', `/api/v1/guilds/${server}/bots/${otherId}`)).status).toBe(204);
      expect(await names(asLuis, general)).not.toContain('hola');
      expect(
        (await asAna('DELETE', `/api/v1/applications/${otherId}`, { name: 'Otro' })).status,
      ).toBe(204);
    });

    it('the DM with the bot: its global commands for DMs, nothing of the server’s', async () => {
      const opened = await asBot(token, 'POST', '/users/@me/channels', {
        recipient_id: compat(luis.id),
      });
      expect(opened.status).toBe(200);
      const dm = internal(opened.body['id']);
      const shown = await names(asLuis, dm);
      expect(shown).toContain('solo-dm');
      expect(shown).toContain('dado');
      expect(shown).not.toContain('admin');
      expect(shown).not.toContain('adultos');

      const used = await use(asLuis, 'solo-dm', { channelId: dm });
      expect(used.status).toBe(201);
      const interaction = await deliveredOf(String(used.body['id']));
      expect(interaction).toMatchObject({ type: 2, context: 1, channel_id: opened.body['id'] });
      expect(interaction['user']).toMatchObject({ id: compat(luis.id) });
      expect(interaction).not.toHaveProperty('member');
      expect(interaction).not.toHaveProperty('guild_id');
    });

    it('a command the bot registers through /api/v10 (U2) shows at once, and goes when deleted', async () => {
      const created = await asBot(
        token,
        'POST',
        `/applications/${compat(botId)}/guilds/${compat(server)}/commands`,
        { name: 'recien', description: 'Just registered' },
      );
      expect(created.status).toBe(201);
      expect(await names(asLuis, general)).toContain('recien');
      const deleted = await fetch(
        `${API}/api/v10/applications/${compat(botId)}/guilds/${compat(server)}/commands/${String(created.body['id'])}`,
        { method: 'DELETE', headers: { authorization: `Bot ${token}` } },
      );
      expect(deleted.status).toBe(204);
      expect(await names(asLuis, general)).not.toContain('recien');
    });

    it('a channel that isn’t visible is a 404, as any conversation route', async () => {
      const answer = await asLuis('GET', `/api/v1/channels/${generate().toString()}/commands`);
      expect(answer.status).toBe(404);
      expect(answer.body).toMatchObject({ code: ErrorCode.UNKNOWN_CHANNEL });
    });
  });

  describe('POST /interactions', () => {
    it('creates it: 201 with its id, the record in Valkey (15 min, the token hashed) and the bot gets it', async () => {
      const used = await use(asLuis, 'dado', {
        channelId: general,
        options: [{ name: 'caras', value: 6 }],
        nonce: 'tab-1',
      });
      expect(used.status).toBe(201);
      const id = String(used.body['id']);
      expect(Object.keys(used.body)).toEqual(['id']);

      const record = parseInteractionRecord(await valkey.get(interactionKey(id)));
      expect(record).toMatchObject({
        id,
        applicationId: botId,
        type: 2,
        commandId: commands['dado'],
        commandType: 1,
        commandName: 'dado',
        guildId: server,
        guildType: 'server',
        channelId: general,
        userId: luis.id,
        targetId: null,
        nonce: 'tab-1',
        delivery: 'gateway',
        answered: false,
        originalMessageId: null,
      });
      expect(record?.deadline).toBe((record?.createdAt ?? 0) + 3000);
      const ttl = await valkey.ttl(interactionKey(id));
      expect(ttl).toBeGreaterThan(890);
      expect(ttl).toBeLessThanOrEqual(900);

      const interaction = await deliveredOf(id);
      const tokenOf = String(interaction['token']);
      expect(record?.tokenHash).toBe(hashInteractionToken(tokenOf));
      expect(await valkey.get(interactionTokenKey(hashInteractionToken(tokenOf)))).toBe(id);
      expect(JSON.stringify(record)).not.toContain(tokenOf);
      expect(interaction).toMatchObject({
        application_id: compat(botId),
        type: 2,
        version: 1,
        guild_id: compat(server),
        channel_id: compat(general),
        locale: 'es-ES',
        guild_locale: 'en-US',
        context: 0,
        data: {
          id: compat(commands['dado'] ?? ''),
          name: 'dado',
          type: 1,
          options: [{ name: 'caras', type: T.INTEGER, value: 6 }],
        },
      });
      const member = interaction['member'] as Json & { user: Json; permissions: string };
      expect(member.user['id']).toBe(compat(luis.id));
      expect(BigInt(member.permissions) & DiscordPermission.USE_APPLICATION_COMMANDS).not.toBe(0n);
      expect(
        BigInt(String(interaction['app_permissions'])) & DiscordPermission.SEND_MESSAGES,
      ).not.toBe(0n);
    });

    it('on a warm path, one query to Postgres besides the session’s two', async () => {
      await use(asLuis, 'dado', { channelId: general, options: [{ name: 'caras', value: 3 }] });
      const used = await use(asLuis, 'dado', {
        channelId: general,
        options: [{ name: 'caras', value: 4 }],
      });
      expect(used.status).toBe(201);
      expect(used.headers.get('server-timing')).toContain('db;desc="3 queries"');
    });

    it('values that don’t fit the stored command: 400 with the problem', async () => {
      const cases: [unknown[], string][] = [
        [[{ name: 'caras', value: 1 }], 'out_of_range'],
        [[{ name: 'caras', value: 'seis' }], 'wrong_type'],
        [[], 'missing_required'],
        [
          [
            { name: 'caras', value: 6 },
            { name: 'extra', value: 1 },
          ],
          'unknown_option',
        ],
      ];
      for (const [options, problem] of cases) {
        const used = await use(asLuis, 'dado', { channelId: general, options });
        expect(used.status, problem).toBe(400);
        expect(used.body['code']).toBe(ErrorCode.INVALID_COMMAND_VALUES);
        expect((used.body['details'] as { problem: { code: string } }).problem.code).toBe(problem);
      }
    });

    it('a stale version: 409 with the current one; an unknown command: 404', async () => {
      const stale = await asLuis('POST', '/api/v1/interactions', {
        kind: 'command',
        commandId: commands['dado'],
        commandVersion: '1',
        channelId: general,
        options: [{ name: 'caras', value: 6 }],
      });
      expect(stale.status).toBe(409);
      expect(stale.body).toMatchObject({
        code: ErrorCode.COMMAND_OUTDATED,
        details: { commandId: commands['dado'], version: await versionOf(commands['dado'] ?? '') },
      });
      const unknown = await asLuis('POST', '/api/v1/interactions', {
        kind: 'command',
        commandId: generate().toString(),
        commandVersion: '1',
        channelId: general,
      });
      expect(unknown.status).toBe(404);
      expect(unknown.body['code']).toBe(ErrorCode.UNKNOWN_COMMAND);
    });

    it('a body that isn’t one: 400', async () => {
      const bad = await asLuis('POST', '/api/v1/interactions', {
        kind: 'nope',
        channelId: general,
      });
      expect(bad.status).toBe(400);
    });

    it('resolved: a person, a role (@everyone as the guild), a mentionable and a channel, with compatible ids', async () => {
      const used = await use(asLuis, 'info', {
        channelId: general,
        options: [
          { name: 'quien', value: carla.id },
          { name: 'rol', value: everyoneRole },
          { name: 'algo', value: mods },
          { name: 'donde', value: quiet },
        ],
      });
      expect(used.status).toBe(201);
      const interaction = await deliveredOf(String(used.body['id']));
      const data = interaction['data'] as {
        options: { name: string; value: string }[];
        resolved: {
          users: Record<string, Json>;
          members: Record<string, Json>;
          roles: Record<string, Json>;
          channels: Record<string, Json>;
        };
      };
      expect(data.options.map((o) => o.value)).toEqual([
        compat(carla.id),
        compat(server),
        compat(mods),
        compat(quiet),
      ]);
      expect(Object.keys(data.resolved.users)).toEqual([compat(carla.id)]);
      expect(data.resolved.members[compat(carla.id)]).toMatchObject({ roles: [compat(mods)] });
      expect(data.resolved.members[compat(carla.id)]).toHaveProperty('permissions');
      expect(data.resolved.members[compat(carla.id)]).not.toHaveProperty('user');
      expect(Object.keys(data.resolved.roles).sort()).toEqual(
        [compat(server), compat(mods)].sort(),
      );
      expect(data.resolved.channels[compat(quiet)]).toMatchObject({
        id: compat(quiet),
        type: 0,
        name: 'quiet',
      });
    });

    it('references that aren’t there or can’t be seen: unknown_reference', async () => {
      const stranger = await createUser();
      const cases: Json[][] = [
        [{ name: 'quien', value: stranger.id }],
        [{ name: 'rol', value: generate().toString() }],
        // A channel Luis doesn't see.
        [{ name: 'donde', value: generate().toString() }],
      ];
      for (const options of cases) {
        const used = await use(asLuis, 'info', { channelId: general, options });
        expect(used.status).toBe(400);
        expect((used.body['details'] as { problem: { code: string } }).problem.code).toBe(
          'unknown_reference',
        );
      }
    });

    it('a user command and a message command: target_id and its resolved', async () => {
      const greeted = await use(asLuis, 'Saludar', { channelId: general, targetId: carla.id });
      expect(greeted.status).toBe(201);
      const greeting = await deliveredOf(String(greeted.body['id']));
      expect(greeting['data']).toMatchObject({
        type: 2,
        name: 'Saludar',
        target_id: compat(carla.id),
        resolved: { users: { [compat(carla.id)]: { id: compat(carla.id) } } },
      });

      const sent = await asCarla<Message>('POST', `/api/v1/channels/${general}/messages`, {
        content: 'cítame',
      });
      expect(sent.status).toBe(201);
      const quoted = await use(asLuis, 'Citar', { channelId: general, targetId: sent.body.id });
      expect(quoted.status).toBe(201);
      const quote = await deliveredOf(String(quoted.body['id']));
      expect(quote['data']).toMatchObject({
        type: 3,
        target_id: compat(sent.body.id),
        resolved: { messages: { [compat(sent.body.id)]: { content: 'cítame' } } },
      });
      // A message of another channel is no target here.
      const elsewhere = await use(asLuis, 'Citar', { channelId: quiet, targetId: sent.body.id });
      expect(elsewhere.status).toBe(400);
    });

    it('autocomplete: type 4 with the focused option, and its own bucket', async () => {
      const typed = await asLuis('POST', '/api/v1/interactions', {
        kind: 'autocomplete',
        commandId: commands['buscar'],
        commandVersion: await versionOf(commands['buscar'] ?? ''),
        channelId: general,
        options: [{ name: 'texto', value: 'an', focused: true }],
      });
      expect(typed.status).toBe(201);
      const interaction = await deliveredOf(String(typed.body['id']));
      expect(interaction).toMatchObject({
        type: 4,
        data: {
          name: 'buscar',
          options: [{ name: 'texto', type: T.STRING, value: 'an', focused: true }],
        },
      });
      const record = parseInteractionRecord(
        await valkey.get(interactionKey(String(typed.body['id']))),
      );
      expect(record?.type).toBe(4);
    });

    it('10 commands every 10 s per person: the 11th is a 429', async () => {
      for (let i = 0; i < 10; i++) {
        const used = await use(asLuis, 'dado', {
          channelId: general,
          options: [{ name: 'caras', value: 6 }],
        });
        expect(used.status).toBe(201);
      }
      const over = await use(asLuis, 'dado', {
        channelId: general,
        options: [{ name: 'caras', value: 6 }],
      });
      expect(over.status).toBe(429);
    });

    it('a timed-out member can’t: 403 MEMBER_TIMED_OUT', async () => {
      await db
        .update(schema.guildMembers)
        .set({ communicationDisabledUntil: new Date(Date.now() + 60_000) })
        .where(
          and(
            eq(schema.guildMembers.guildId, BigInt(server)),
            eq(schema.guildMembers.userId, BigInt(carla.id)),
          ),
        );
      // What the timeout route does: the access of the server goes (docs/04, cache).
      await valkey.publish('access:invalidate', JSON.stringify({ guildId: server }));
      await new Promise((resolve) => setTimeout(resolve, 100));
      try {
        const used = await use(asCarla, 'info', { channelId: general, options: [] });
        expect(used.status).toBe(403);
        expect(used.body['code']).toBe(ErrorCode.MEMBER_TIMED_OUT);
      } finally {
        await db
          .update(schema.guildMembers)
          .set({ communicationDisabledUntil: null })
          .where(
            and(
              eq(schema.guildMembers.guildId, BigInt(server)),
              eq(schema.guildMembers.userId, BigInt(carla.id)),
            ),
          );
        await valkey.publish('access:invalidate', JSON.stringify({ guildId: server }));
      }
    });
  });
});
