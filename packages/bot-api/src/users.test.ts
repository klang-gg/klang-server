import type { APIApplication, APIGuildMember, APIUser } from 'discord-api-types/v10';
import { describe, expect, expectTypeOf, it } from 'vitest';

import { compatId } from './ids.js';
import { parseApiInput } from './schemas.js';
import {
  ana,
  bob,
  BOT_ID,
  botUser,
  CONTEXT,
  EVERYONE_ID,
  GUILD_ID,
  idAt,
  member,
  MOD_ROLE_ID,
  WEBHOOK_ID,
} from './testing/fixtures.js';
import {
  apiEditApplicationSchema,
  deletedApiUser,
  interactionsUrlInvalid,
  toApiApplication,
  toApiMember,
  toApiMemberWithoutUser,
  toApiReadyApplication,
  toApiUser,
  webhookApiUser,
} from './users.js';

/** What a library gets after JSON: no `undefined` left in the object. */
function asJson(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value)) as unknown;
}

describe('toApiUser', () => {
  it('a person: compatible id, no discriminator, display name, hashes, public flags', () => {
    const user = toApiUser(ana);
    expectTypeOf(user).toEqualTypeOf<APIUser>();
    expect(user).toStrictEqual({
      id: compatId(ana.id),
      username: 'ana',
      discriminator: '0',
      global_name: 'Ana',
      avatar: `a_${idAt(30)}_webp`,
      banner: null,
      accent_color: 0x3366ff,
      public_flags: 1 | 512,
    });
    expect(user.avatar?.startsWith('a_')).toBe(true);
    // Never the email nor the status.
    expect(JSON.stringify(user)).not.toContain('example.com');
    expect(user).toStrictEqual(asJson(user));
  });

  it('a bot carries bot: true; a person doesn’t carry the field', () => {
    expect(toApiUser(botUser).bot).toBe(true);
    expect('bot' in toApiUser(bob)).toBe(false);
  });

  it('itself (users/@me, READY): the owner-only fields, email always null', () => {
    const self = toApiUser(botUser, { self: true, verifiedBot: true });
    expect(self).toMatchObject({
      bot: true,
      verified: true,
      mfa_enabled: false,
      email: null,
      locale: 'en-US',
      flags: 1 << 16,
      public_flags: 1 << 16,
    });
  });

  it('a deleted author and a webhook author', () => {
    expect(deletedApiUser()).toStrictEqual({
      id: compatId(0n),
      username: 'deleted_user',
      discriminator: '0',
      global_name: 'Deleted user',
      avatar: null,
      public_flags: 0,
    });
    expect(webhookApiUser({ id: WEBHOOK_ID, name: 'GitHub', avatarUrl: null })).toStrictEqual({
      id: compatId(WEBHOOK_ID),
      username: 'GitHub',
      discriminator: '0000',
      global_name: null,
      avatar: null,
      bot: true,
      public_flags: 0,
    });
    expect(
      webhookApiUser({
        id: WEBHOOK_ID,
        name: 'x',
        avatarUrl: `https://x/webhooks/${WEBHOOK_ID}/9.png`,
      }).avatar,
    ).toBe('9_png_webhook');
  });
});

describe('toApiMember', () => {
  it('roles without @everyone, compatible ids, the timeout and neutral fields', () => {
    const value = toApiMember(CONTEXT, {
      ...member(ana, [MOD_ROLE_ID, EVERYONE_ID]),
      nickname: 'Anita',
      communicationDisabledUntil: '2026-11-15T00:00:00.000Z',
      mute: true,
    });
    expectTypeOf(value).toEqualTypeOf<APIGuildMember>();
    expect(value).toStrictEqual({
      user: toApiUser(ana),
      nick: 'Anita',
      avatar: null,
      banner: null,
      roles: [compatId(MOD_ROLE_ID)],
      joined_at: '2026-02-01T10:00:00.000Z',
      premium_since: null,
      deaf: false,
      mute: true,
      flags: 0,
      pending: false,
      communication_disabled_until: '2026-11-15T00:00:00.000Z',
    });
  });

  it('a bot member bypasses verification; without a timeout field it’s null', () => {
    const { communicationDisabledUntil: _, ...rest } = member(botUser);
    const partial = toApiMemberWithoutUser(CONTEXT, rest);
    expect(partial.flags).toBe(4);
    expect(partial.communication_disabled_until).toBeNull();
    expect('user' in partial).toBe(false);
    expect(GUILD_ID).not.toBe(EVERYONE_ID);
  });
});

describe('applications', () => {
  it('as /applications/@me: private, no team, its bot and its owner', () => {
    const app = toApiApplication({
      id: BOT_ID,
      name: 'Ping Bot',
      description: 'Answers pong',
      iconUrl: botUser.avatarUrl,
      flags: 1 << 19,
      bot: botUser,
      owner: ana,
      guildCount: 3,
    });
    expectTypeOf(app).toEqualTypeOf<APIApplication>();
    expect(app).toMatchObject({
      id: compatId(BOT_ID),
      name: 'Ping Bot',
      description: 'Answers pong',
      summary: '',
      bot_public: false,
      bot_require_code_grant: false,
      verify_key: '',
      team: null,
      flags: 1 << 19,
      flags_new: String(1 << 19),
      approximate_guild_count: 3,
      redirect_uris: [],
      interactions_endpoint_url: null,
    });
    expect(app.owner?.id).toBe(compatId(ana.id));
    expect(app.bot?.bot).toBe(true);
    expect(app.icon).not.toBeNull();
  });

  it('without a count it doesn’t invent one; the READY’s application', () => {
    const app = toApiApplication({
      id: BOT_ID,
      name: 'x',
      description: '',
      iconUrl: null,
      flags: 0,
      bot: botUser,
      owner: ana,
    });
    expect('approximate_guild_count' in app).toBe(false);
    expect(app.icon).toBeNull();
    // 0.0.26: the public key and the interactions URL, as discord-interactions users copy them.
    const withUrl = toApiApplication({
      id: BOT_ID,
      name: 'x',
      description: '',
      iconUrl: null,
      flags: 0,
      bot: botUser,
      owner: ana,
      verifyKey: 'ab'.repeat(32),
      interactionsEndpointUrl: 'https://bot.example.com/interactions',
    });
    expect(withUrl.verify_key).toBe('ab'.repeat(32));
    expect(withUrl.interactions_endpoint_url).toBe('https://bot.example.com/interactions');
    expect(toApiReadyApplication({ id: BOT_ID, flags: 1 << 15 })).toEqual({
      id: compatId(BOT_ID),
      flags: 1 << 15,
    });
  });
});

describe('editing the application (PATCH /applications/@me, 0.0.26)', () => {
  it('takes the interactions URL, empty or null to clear it', () => {
    for (const value of ['https://bot.example.com/i', '', null]) {
      const result = parseApiInput(apiEditApplicationSchema, { interactions_endpoint_url: value });
      expect(result.ok).toBe(true);
    }
    expect(parseApiInput(apiEditApplicationSchema, {}).ok).toBe(true);
  });

  it('refuses Discord’s other fields on each one, never ignoring them', () => {
    const result = parseApiInput(apiEditApplicationSchema, {
      description: 'x',
      interactions_endpoint_url: 'https://bot.example.com/i',
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.body.code).toBe(50035);
    expect(result.error.body.errors).toHaveProperty('description');
    expect(result.error.body.errors).not.toHaveProperty('interactions_endpoint_url');
    const long = parseApiInput(apiEditApplicationSchema, {
      interactions_endpoint_url: `https://a.com/${'x'.repeat(600)}`,
    });
    expect(long.ok).toBe(false);
  });

  it('a URL that fails the check: 50035 on the field, saying which part', () => {
    const error = interactionsUrlInvalid('bad_signature');
    expect(error.status).toBe(400);
    expect(error.body.code).toBe(50035);
    expect(error.body.errors).toEqual({
      interactions_endpoint_url: {
        _errors: [
          {
            code: 'APPLICATION_INTERACTIONS_ENDPOINT_URL_INVALID',
            message: expect.stringContaining('401') as unknown,
          },
        ],
      },
    });
  });
});
