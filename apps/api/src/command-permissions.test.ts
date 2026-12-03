import { schema, and, eq } from '@klang/db';
import {
  DEVELOPER_TERMS_VERSION,
  DiscordPermission,
  ErrorCode,
  Permission,
  generate,
  toCompatId,
  type ChannelCommands,
  type CommandPermission,
  type CreatedApplication,
  type GuildApplicationCommands,
  type GuildBot,
} from '@klang/shared';
import { Valkey } from 'iovalkey';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * Who can use a bot's commands, set in Server settings › Integrations › a bot › Commands (Klang
 * 0.0.26, U8; docs/04, "Comandos de apps"; docs/09) against the API of the `.env`: reading them,
 * who can change them (`MANAGE_GUILD` and the command's own requirement), the cap of 100, targets
 * of another server, the audit log, `APPLICATION_COMMANDS_UPDATE`, the lists of the people (the
 * catalogue dropped) and the bots' read-only `GET` of `/api/v10` reading what was written.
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
  readonly body: T;
}

const compat = (id: string | bigint): string => toCompatId(BigInt(id)).toString();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
      username: `p${suffix}`,
      displayName: 'Permissions tester',
      email: `p${suffix}@example.com`,
      password: PASSWORD,
    }),
  });
  if (!registration.ok) throw new Error(`Could not register (${String(registration.status)}).`);
  return { cookie, id: me.id };
}

function as(user: User) {
  return async <T = Json>(method: string, path: string, body?: unknown): Promise<Answer<T>> => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        ...WEB,
        cookie: user.cookie,
        'accept-language': 'es-ES',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
  };
}

async function insertCommand(
  applicationId: string,
  seed: {
    name: string;
    type?: 1 | 2 | 3;
    guildId?: string;
    defaultMemberPermissions?: bigint | null;
    contexts?: number[] | null;
    nameLocalizations?: Record<string, string>;
  },
): Promise<string> {
  const id = generate();
  await db.insert(schema.applicationCommands).values({
    id,
    applicationId: BigInt(applicationId),
    guildId: seed.guildId === undefined ? null : BigInt(seed.guildId),
    type: seed.type ?? 1,
    name: seed.name,
    description: (seed.type ?? 1) === 1 ? 'A command' : '',
    nameLocalizations: seed.nameLocalizations ?? null,
    options: [],
    defaultMemberPermissions: seed.defaultMemberPermissions ?? null,
    contexts: seed.contexts ?? null,
    version: generate(),
  });
  return id.toString();
}

describe('who can use a bot’s commands, in Integrations', () => {
  let ana: User;
  let luis: User;
  let carla: User;
  let asAna: ReturnType<typeof as>;
  let asLuis: ReturnType<typeof as>;
  let asCarla: ReturnType<typeof as>;
  let server: string;
  let otherServer: string;
  let general: string;
  let quiet: string;
  let category: string;
  let otherChannel: string;
  let otherRole: string;
  let everyoneRole: string;
  let mods: string;
  let managers: string;
  let botId: string;
  let token: string;
  let otherBot: string;
  const commands: Record<string, string> = {};
  let listener: Valkey;
  const events: { channel: string; event: string; data: Json }[] = [];

  const base = (application = botId) => `/api/v1/guilds/${server}/applications/${application}`;
  const put = (who: ReturnType<typeof as>, commandId: string, permissions: CommandPermission[]) =>
    who('PUT', `${base()}/commands/${commandId}/permissions`, { permissions });

  async function names(who: ReturnType<typeof as>, channel: string): Promise<string[]> {
    const answer = await who<ChannelCommands>('GET', `/api/v1/channels/${channel}/commands`);
    expect(answer.status).toBe(200);
    return answer.body.commands.map((command) => command.name).sort();
  }

  async function clearLimits(): Promise<void> {
    await valkey.del(
      ...[ana, luis, carla].flatMap((user) => [
        `rl:global:${user.id}`,
        `rl:command-permissions:${user.id}`,
        `rl:channel-commands:${user.id}`,
      ]),
    );
  }

  beforeAll(async () => {
    [ana, luis, carla] = await Promise.all([createUser(), createUser(), createUser()]);
    asAna = as(ana);
    asLuis = as(luis);
    asCarla = as(carla);
    await db
      .insert(schema.botDevelopers)
      .values({ userId: BigInt(ana.id) })
      .onConflictDoNothing();

    const guild = await asAna<{
      id: string;
      channels: { id: string; type: string }[];
      roles: { id: string; isEveryone: boolean }[];
    }>('POST', '/api/v1/guilds', { name: 'Integrations' });
    server = guild.body.id;
    general = guild.body.channels.find((c) => c.type === 'text')?.id ?? '';
    everyoneRole = guild.body.roles.find((role) => role.isEveryone)?.id ?? '';
    const invite = await asAna<{ code: string }>('POST', `/api/v1/channels/${general}/invites`, {});
    expect((await asLuis('POST', `/api/v1/invites/${invite.body.code}`)).status).toBe(200);
    expect((await asCarla('POST', `/api/v1/invites/${invite.body.code}`)).status).toBe(200);
    quiet = (
      await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/channels`, {
        type: 'text',
        name: 'quiet',
      })
    ).body.id;
    category = (
      await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/channels`, {
        type: 'category',
        name: 'Things',
      })
    ).body.id;
    const role = async (name: string, permissions: bigint) =>
      (
        await asAna<{ id: string }>('POST', `/api/v1/guilds/${server}/roles`, {
          name,
          permissions: String(permissions),
        })
      ).body.id;
    mods = await role('Mods', 0n);
    managers = await role('Managers', Permission.MANAGE_GUILD);
    expect(
      (await asAna('PUT', `/api/v1/guilds/${server}/members/${carla.id}/roles/${mods}`)).status,
    ).toBe(204);

    // Another server of Ana's, with its own role and channel: never targets here.
    const other = await asAna<{ id: string; channels: { id: string; type: string }[] }>(
      'POST',
      '/api/v1/guilds',
      { name: 'Elsewhere' },
    );
    otherServer = other.body.id;
    otherChannel = other.body.channels.find((c) => c.type === 'text')?.id ?? '';
    otherRole = (
      await asAna<{ id: string }>('POST', `/api/v1/guilds/${otherServer}/roles`, {
        name: 'Theirs',
        permissions: '0',
      })
    ).body.id;

    const install = async (name: string) => {
      const created = await asAna<CreatedApplication>('POST', '/api/v1/applications', {
        name,
        acceptTermsVersion: DEVELOPER_TERMS_VERSION,
      });
      expect(created.status).toBe(201);
      const installed = await asAna<GuildBot>('POST', '/api/v1/oauth2/authorize', {
        clientId: created.body.application.compatId,
        guildId: server,
        permissions: String(DiscordPermission.VIEW_CHANNEL | DiscordPermission.SEND_MESSAGES),
      });
      expect(installed.status).toBe(201);
      return created.body;
    };
    const dado = await install('Dado');
    botId = dado.application.id;
    token = dado.token;
    otherBot = (await install('Otro')).application.id;

    commands['dado'] = await insertCommand(botId, {
      name: 'dado',
      nameLocalizations: { 'es-ES': 'dado', 'en-US': 'dice' },
    });
    commands['ban'] = await insertCommand(botId, {
      name: 'ban',
      defaultMemberPermissions: Permission.BAN_MEMBERS,
    });
    commands['config'] = await insertCommand(botId, {
      name: 'config',
      guildId: server,
      defaultMemberPermissions: Permission.MANAGE_GUILD,
    });
    commands['Bookmark'] = await insertCommand(botId, { name: 'Bookmark', type: 3 });
    // Only in the DM with the bot: not one of the server's.
    commands['solo-dm'] = await insertCommand(botId, { name: 'solo-dm', contexts: [1] });
    commands['otro'] = await insertCommand(otherBot, { name: 'otro' });
    await valkey.publish('commands:invalidate', JSON.stringify({ guildId: server }));
    await sleep(100);

    listener = new Valkey(process.env['VALKEY_URL'] ?? '');
    listener.on('message', (channel: string, raw: string) => {
      const parsed = JSON.parse(raw) as { event: string; data: Json };
      events.push({ channel, event: parsed.event, data: parsed.data });
    });
    await listener.subscribe(`guild:${server}`);
    await clearLimits();
  }, 60_000);

  beforeEach(clearLimits);

  afterAll(async () => {
    await listener.quit();
    await sql.end();
    valkey.disconnect();
  });

  it('reads its commands here (global and the server’s, in Spanish) and who can edit each', async () => {
    const answer = await asAna<GuildApplicationCommands>('GET', `${base()}/commands`);
    expect(answer.status).toBe(200);
    expect(answer.body.application).toMatchObject({ id: botId, name: 'Dado' });
    expect(answer.body.commands.map((command) => command.name)).toEqual([
      'ban',
      'config',
      'dado',
      'Bookmark',
    ]);
    expect(answer.body.commands.find((c) => c.name === 'config')).toMatchObject({
      guildId: server,
      defaultMemberPermissions: String(Permission.MANAGE_GUILD),
      editable: true,
    });
    expect(answer.body.commands.find((c) => c.name === 'dado')?.defaultMemberPermissions).toBe(
      null,
    );
    expect(answer.body.permissions).toEqual([]);
    expect(answer.body.editableAll).toBe(true);
  });

  it('only with MANAGE_GUILD: Luis reads and writes nothing, until he manages the server', async () => {
    expect((await asLuis('GET', `${base()}/commands`)).status).toBe(403);
    expect((await put(asLuis, commands['dado'] ?? '', [])).status).toBe(403);

    expect(
      (await asAna('PUT', `/api/v1/guilds/${server}/members/${luis.id}/roles/${managers}`)).status,
    ).toBe(204);
    try {
      const read = await asLuis<GuildApplicationCommands>('GET', `${base()}/commands`);
      expect(read.status).toBe(200);
      // He can't use /ban (BAN_MEMBERS), so he can't open it to anyone, nor all the commands.
      const editable = Object.fromEntries(read.body.commands.map((c) => [c.name, c.editable]));
      expect(editable).toEqual({ ban: false, config: true, dado: true, Bookmark: true });
      expect(read.body.editableAll).toBe(false);

      const ban = await put(asLuis, commands['ban'] ?? '', [
        { id: mods, type: 'role', allowed: true },
      ]);
      expect(ban.status).toBe(403);
      expect(ban.body['code']).toBe(ErrorCode.MISSING_PERMISSIONS);
      expect((await put(asLuis, botId, [])).status).toBe(403);
      expect((await put(asLuis, commands['dado'] ?? '', [])).status).toBe(200);
    } finally {
      await asAna('DELETE', `/api/v1/guilds/${server}/members/${luis.id}/roles/${managers}`);
    }
  });

  it('a role stops seeing a command: written, logged, announced, and read by the bots', async () => {
    expect(await names(asCarla, general)).toContain('dado');
    const since = events.length;

    const answer = await put(asAna, commands['dado'] ?? '', [
      { id: mods, type: 'role', allowed: false },
      { id: everyoneRole, type: 'role', allowed: true },
      { id: server, type: 'channel', allowed: true },
    ]);
    expect(answer.status).toBe(200);
    expect(answer.body['entries']).toHaveLength(3);

    // The people of the server hear it; Carla (Mods) no longer gets it, Luis does.
    await expect
      .poll(() =>
        events
          .slice(since)
          .find((e) => e.event === 'APPLICATION_COMMANDS_UPDATE' && e.data['guildId'] === server),
      )
      .toBeTruthy();
    expect(await names(asCarla, general)).not.toContain('dado');
    expect(await names(asLuis, general)).toContain('dado');

    const [logged] = await db
      .select()
      .from(schema.auditLogs)
      .where(
        and(
          eq(schema.auditLogs.guildId, BigInt(server)),
          eq(schema.auditLogs.action, 'guild_update'),
        ),
      )
      .orderBy(schema.auditLogs.id)
      .limit(10)
      .then((rows) => rows.slice(-1));
    expect(logged?.actorId?.toString()).toBe(ana.id);
    expect(logged?.targetId?.toString()).toBe(botId);
    expect(logged?.changes).toMatchObject({
      commandPermissions: {
        before: { applicationName: 'Dado', command: { name: 'dado', type: 1 }, entries: [] },
        after: {
          command: { id: commands['dado'] },
          entries: [{ id: mods, type: 'role', allowed: false }, {}, {}],
        },
      },
    });

    // The bots' read-only GET (U2) reads it, in Discord's ids.
    const bot = await fetch(
      `${API}/api/v10/applications/${compat(botId)}/guilds/${compat(server)}/commands/${compat(commands['dado'] ?? '')}/permissions`,
      { headers: { authorization: `Bot ${token}` } },
    );
    expect(bot.status).toBe(200);
    const permissions = ((await bot.json()) as { permissions: Json[] }).permissions;
    expect(permissions).toEqual(
      expect.arrayContaining([
        { id: compat(mods), type: 1, permission: false },
        { id: compat(server), type: 1, permission: true },
        { id: (BigInt(compat(server)) - 1n).toString(), type: 3, permission: true },
      ]),
    );

    // Read back in Integrations; an empty list resets it.
    const read = await asAna<GuildApplicationCommands>('GET', `${base()}/commands`);
    expect(read.body.permissions).toHaveLength(1);
    expect(read.body.permissions[0]?.commandId).toBe(commands['dado']);
    expect(read.body.permissions[0]?.entries).toContainEqual({
      id: mods,
      type: 'role',
      allowed: false,
    });
    expect((await put(asAna, commands['dado'] ?? '', [])).status).toBe(200);
    expect(await names(asCarla, general)).toContain('dado');
  });

  it('the application’s entry: a channel where none of its commands are used', async () => {
    expect((await put(asAna, botId, [{ id: quiet, type: 'channel', allowed: false }])).status).toBe(
      200,
    );
    // Only Dado's: the other bot's commands go on.
    expect(await names(asCarla, quiet)).toEqual(['otro']);
    expect(await names(asCarla, general)).toContain('dado');
    // The owner is an administrator: she uses them anywhere.
    expect(await names(asAna, quiet)).toContain('dado');
    const read = await asAna<GuildApplicationCommands>('GET', `${base()}/commands`);
    expect(read.body.permissions).toEqual([
      { commandId: botId, entries: [{ id: quiet, type: 'channel', allowed: false }] },
    ]);
    expect((await put(asAna, botId, [])).status).toBe(200);
    expect(await names(asCarla, quiet)).toContain('dado');
  });

  it('at most 100 entries, each target once', async () => {
    const many = Array.from({ length: 101 }, () => ({
      id: generate().toString(),
      type: 'role' as const,
      allowed: true,
    }));
    const tooMany = await put(asAna, commands['dado'] ?? '', many);
    expect(tooMany.status).toBe(400);
    expect(tooMany.body['code']).toBe(ErrorCode.INVALID_BODY);
    const twice = await put(asAna, commands['dado'] ?? '', [
      { id: mods, type: 'role', allowed: true },
      { id: mods, type: 'role', allowed: false },
    ]);
    expect(twice.status).toBe(400);
  });

  it('a role or channel of another server, a category, or the wrong type: refused', async () => {
    const dado = commands['dado'] ?? '';
    const role = await put(asAna, dado, [{ id: otherRole, type: 'role', allowed: true }]);
    expect(role.status).toBe(400);
    expect(role.body).toMatchObject({ code: ErrorCode.UNKNOWN_ROLE, details: { id: otherRole } });
    const channel = await put(asAna, dado, [{ id: otherChannel, type: 'channel', allowed: true }]);
    expect(channel.status).toBe(400);
    expect(channel.body).toMatchObject({
      code: ErrorCode.UNKNOWN_CHANNEL,
      details: { id: otherChannel },
    });
    // Another server's id isn't "every channel" here.
    expect(
      (await put(asAna, dado, [{ id: otherServer, type: 'channel', allowed: true }])).body['code'],
    ).toBe(ErrorCode.UNKNOWN_CHANNEL);
    expect(
      (await put(asAna, dado, [{ id: category, type: 'channel', allowed: true }])).body['code'],
    ).toBe(ErrorCode.UNKNOWN_CHANNEL);
    // A channel sent as a role, or the other way round.
    expect(
      (await put(asAna, dado, [{ id: quiet, type: 'role', allowed: true }])).body['code'],
    ).toBe(ErrorCode.UNKNOWN_ROLE);
    expect(
      (await put(asAna, dado, [{ id: mods, type: 'channel', allowed: true }])).body['code'],
    ).toBe(ErrorCode.UNKNOWN_CHANNEL);
    const written = await db
      .select()
      .from(schema.applicationCommandPermissions)
      .where(
        and(
          eq(schema.applicationCommandPermissions.guildId, BigInt(server)),
          eq(schema.applicationCommandPermissions.commandId, BigInt(dado)),
        ),
      )
      .limit(10);
    expect(written).toEqual([]);
  });

  it('a command of another bot, one only for DMs, or a bot not installed: not found', async () => {
    expect((await put(asAna, commands['otro'] ?? '', [])).status).toBe(404);
    expect((await put(asAna, commands['solo-dm'] ?? '', [])).body['code']).toBe(
      ErrorCode.UNKNOWN_COMMAND,
    );
    const notHere = await asAna(
      'GET',
      `/api/v1/guilds/${otherServer}/applications/${botId}/commands`,
    );
    expect(notHere.status).toBe(404);
    expect(notHere.body['code']).toBe(ErrorCode.UNKNOWN_APPLICATION);
  });
});
