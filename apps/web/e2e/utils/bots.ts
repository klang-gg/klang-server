import type { Application, AuthorizeInfo, DeveloperStatus, GuildBot } from '@klang/shared';
import { DEVELOPER_TERMS_VERSION, Permission, toCompatId } from '@klang/shared';
import type { Page, Route } from '@playwright/test';

import { sql } from './staff.js';
import { API } from './users.js';

/** Klang's epoch (packages/shared snowflake.ts). */
const EPOCH = 1735689600000n;
let sequence = 0n;

/** A snowflake of now, unique in this process (the worker bits say "the tests"). */
export function snowflake(): string {
  sequence = (sequence + 1n) & 0xfffn;
  return (
    ((BigInt(Date.now()) - EPOCH) << 22n) |
    (31n << 17n) |
    (31n << 12n) |
    sequence
  ).toString();
}

export const compat = (id: string): string => toCompatId(BigInt(id)).toString();

export interface SeededBot {
  readonly id: string;
  readonly name: string;
  readonly username: string;
  readonly roleId: string;
}

/**
 * A bot installed in a server, written straight in the database as the install would leave it
 * (docs/02, "Bots y aplicaciones"): its user (`bot = true`), its application, the member, its
 * managed role (`application_id`) and the installation. Only in the stack under test
 * (`E2E_DB`); it's what the person's gateway and API read, so the BOT tag and the role's lock
 * are the real ones.
 */
export function seedBot(guildId: string, ownerId: string, name: string): SeededBot {
  const id = snowflake();
  const roleId = snowflake();
  const username = `bot${id.slice(-8)}`;
  sql(`
    INSERT INTO users (id, username, display_name, email, bot)
      VALUES (${id}, '${username}', '${name}', '${id}@bots.invalid', true);
    INSERT INTO applications (id, owner_id, name, description)
      VALUES (${id}, ${ownerId}, '${name}', 'Contesta a los pings.');
    INSERT INTO guild_members (guild_id, user_id) VALUES (${guildId}, ${id});
    INSERT INTO roles (id, guild_id, name, permissions, position, application_id)
      VALUES (${roleId}, ${guildId}, '${name}', ${String(Permission.VIEW_CHANNEL | Permission.SEND_MESSAGES)}, 1, ${id});
    INSERT INTO member_roles (guild_id, user_id, role_id) VALUES (${guildId}, ${id}, ${roleId});
    INSERT INTO application_installations (application_id, guild_id, installer_id, managed_role_id)
      VALUES (${id}, ${guildId}, ${ownerId}, ${roleId});
  `);
  return { id, name, username, roleId };
}

/** A message of the bot in a channel, as `sendMessageAs` would write it. */
export function seedBotMessage(
  guildId: string,
  channelId: string,
  botId: string,
  content: string,
): string {
  const id = snowflake();
  sql(`
    INSERT INTO messages (id, channel_id, guild_id, author_id, content)
      VALUES (${id}, ${channelId}, ${guildId}, ${botId}, '${content}');
  `);
  return id;
}

// --- The internal API of bots, answered in the browser (its routes are U5's) ---

/** Answers a route with JSON, from the API's origin (CORS with credentials, like the API). */
export async function json(route: Route, body: unknown, status = 200): Promise<void> {
  const origin = route.request().headers()['origin'] ?? '*';
  if (route.request().method() === 'OPTIONS') {
    await route.fulfill({
      status: 204,
      headers: {
        'access-control-allow-origin': origin,
        'access-control-allow-credentials': 'true',
        'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE',
        'access-control-allow-headers': 'content-type',
      },
    });
    return;
  }
  await route.fulfill({
    status,
    contentType: 'application/json',
    headers: {
      'access-control-allow-origin': origin,
      'access-control-allow-credentials': 'true',
    },
    body: body === null ? '' : JSON.stringify(body),
  });
}

export function developerStatus(overrides: Partial<DeveloperStatus> = {}): DeveloperStatus {
  return {
    developer: true,
    request: null,
    botsEnabled: true,
    termsVersion: DEVELOPER_TERMS_VERSION,
    acceptedTermsVersion: null,
    termsAcceptedAt: null,
    termsAccepted: false,
    applicationCount: 0,
    applicationLimit: 10,
    ...overrides,
  };
}

/** Whether you're in the beta: `/users/@me/developer`. */
export async function mockDeveloper(page: Page, status: DeveloperStatus): Promise<void> {
  await page.route(`${API}/api/v1/users/@me/developer`, (route) => json(route, status));
}

export function application(
  id: string,
  name: string,
  overrides: Partial<Application> = {},
): Application {
  return {
    id,
    compatId: compat(id),
    name,
    description: '',
    iconUrl: null,
    bot: {
      id,
      username: `${name.toLowerCase().replace(/[^a-z0-9]/g, '')}bot`,
      displayName: name,
      avatarUrl: null,
      bannerUrl: null,
      accentColor: null,
      bio: null,
      isAnonymous: false,
      email: null,
      emailVerified: false,
      status: 'offline',
      flags: '0',
      overture: null,
      createdAt: new Date().toISOString(),
      bot: true,
    },
    flags: 0,
    intents: { guildMembers: false, messageContent: false },
    guildCount: 0,
    guildLimit: 100,
    verified: false,
    suspension: null,
    token: { createdAt: new Date().toISOString(), lastUsedAt: null },
    createdAt: new Date().toISOString(),
    verifyKey: '5d6c1a0e9b0c3a7e4f2d8b6a1c0e9f8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a29',
    interactionsEndpointUrl: null,
    ...overrides,
  };
}

/** A token with the right shape (docs/12, 12.5): three parts, `klang_` in the third. */
export function fakeToken(id: string, seed: string): string {
  const one = Buffer.from(compat(id)).toString('base64url');
  return `${one}.Z0tC8w.klang_${seed.padEnd(38, 'x').slice(0, 38)}`;
}

export type { AuthorizeInfo, GuildBot };

/** A person as the API sends them (`PublicUser`, without `bot`). */
export function person(id: string, displayName: string, username = displayName.toLowerCase()) {
  const { bot: _bot, ...rest } = application(id, displayName).bot;
  return { ...rest, displayName, username };
}
