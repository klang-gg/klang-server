import { describe, expect, it } from 'vitest';

import {
  ALL_DISCORD_PERMISSIONS,
  ApplicationFlag,
  applicationNameProblem,
  authorizeQuerySchema,
  compatIdOf,
  flagsAboveFreeGuilds,
  flagsWithIntents,
  grantableDiscordPermissions,
  installLink,
  intentsLostAboveFreeGuilds,
  intentsOfFlags,
  reviewedIntentsOfFlags,
  unreviewedIntentsTurnedOn,
  untranslatedDiscordPermissions,
  updateApplicationSchema,
} from './applications.js';
import { DiscordPermission, fromDiscordPermissions } from './discord.js';
import { ALL_PERMISSIONS, Permission } from './permissions.js';
import { COMPAT_ID_OFFSET } from './snowflake.js';

describe('the application flags', () => {
  it('are Discord’s numbers', () => {
    // `ApplicationFlags` of discord-api-types 0.38.58 (`@klang/shared` doesn't depend on it).
    expect(ApplicationFlag.GATEWAY_PRESENCE).toBe(4096);
    expect(ApplicationFlag.GATEWAY_PRESENCE_LIMITED).toBe(8192);
    expect(ApplicationFlag.GATEWAY_GUILD_MEMBERS).toBe(16384);
    expect(ApplicationFlag.GATEWAY_GUILD_MEMBERS_LIMITED).toBe(32768);
    expect(ApplicationFlag.GATEWAY_MESSAGE_CONTENT).toBe(262144);
    expect(ApplicationFlag.GATEWAY_MESSAGE_CONTENT_LIMITED).toBe(524288);
  });

  it('turn intents on with the limited bit and off with both', () => {
    const on = flagsWithIntents(0, { guildMembers: true, messageContent: true });
    expect(on).toBe(
      ApplicationFlag.GATEWAY_GUILD_MEMBERS_LIMITED |
        ApplicationFlag.GATEWAY_MESSAGE_CONTENT_LIMITED,
    );
    expect(intentsOfFlags(on)).toEqual({ guildMembers: true, messageContent: true });

    const reviewed = ApplicationFlag.GATEWAY_MESSAGE_CONTENT;
    expect(intentsOfFlags(reviewed)).toEqual({ guildMembers: false, messageContent: true });
    expect(flagsWithIntents(reviewed, { messageContent: false })).toBe(0);
    // What isn't mentioned stays.
    expect(flagsWithIntents(on, { guildMembers: false })).toBe(
      ApplicationFlag.GATEWAY_MESSAGE_CONTENT_LIMITED,
    );
  });
});

describe('past the free servers (0.0.30)', () => {
  const MEMBERS_LIMITED = ApplicationFlag.GATEWAY_GUILD_MEMBERS_LIMITED;
  const CONTENT_LIMITED = ApplicationFlag.GATEWAY_MESSAGE_CONTENT_LIMITED;
  const CONTENT = ApplicationFlag.GATEWAY_MESSAGE_CONTENT;

  it('keeps only the reviewed intents: every limited bit goes', () => {
    expect(flagsAboveFreeGuilds(MEMBERS_LIMITED | CONTENT)).toBe(CONTENT);
    expect(intentsOfFlags(flagsAboveFreeGuilds(MEMBERS_LIMITED | CONTENT))).toEqual({
      guildMembers: false,
      messageContent: true,
    });
    expect(flagsAboveFreeGuilds(ApplicationFlag.GATEWAY_PRESENCE_LIMITED)).toBe(0);
    // Other bits of the flags are left alone.
    expect(flagsAboveFreeGuilds(1 | CONTENT_LIMITED)).toBe(1);
  });

  it('says which intents are lost: on only by their limited bit', () => {
    expect(intentsLostAboveFreeGuilds(MEMBERS_LIMITED | CONTENT)).toEqual(['guildMembers']);
    expect(intentsLostAboveFreeGuilds(MEMBERS_LIMITED | CONTENT_LIMITED)).toEqual([
      'guildMembers',
      'messageContent',
    ]);
    expect(intentsLostAboveFreeGuilds(CONTENT | CONTENT_LIMITED)).toEqual([]);
    expect(intentsLostAboveFreeGuilds(0)).toEqual([]);
  });

  it('knows the reviewed ones and the ones a change turns on without review', () => {
    expect(reviewedIntentsOfFlags(CONTENT | MEMBERS_LIMITED)).toEqual({
      guildMembers: false,
      messageContent: true,
    });
    expect(
      unreviewedIntentsTurnedOn(CONTENT, { guildMembers: true, messageContent: true }),
    ).toEqual(['guildMembers']);
    // Already on (limited), turning off, or reviewed: nothing new.
    expect(unreviewedIntentsTurnedOn(MEMBERS_LIMITED, { guildMembers: true })).toEqual([]);
    expect(unreviewedIntentsTurnedOn(0, { guildMembers: false })).toEqual([]);
    expect(unreviewedIntentsTurnedOn(0, {})).toEqual([]);
  });

  it('turning a reviewed intent on again doesn’t add its limited bit', () => {
    expect(flagsWithIntents(CONTENT, { messageContent: true })).toBe(CONTENT);
  });
});

describe('the application name', () => {
  it('is 2 to 32 characters and never passes for Klang', () => {
    expect(applicationNameProblem('Lumen')).toBeNull();
    expect(applicationNameProblem('  ')).toBe('empty');
    expect(applicationNameProblem('a')).toBe('too_short');
    expect(applicationNameProblem('x'.repeat(33))).toBe('too_long');
    expect(applicationNameProblem('everyone')).toBe('reserved');
    expect(applicationNameProblem('Klang Bot')).toBe('impersonation');
    expect(applicationNameProblem('KIang helper')).toBe('impersonation');
  });
});

describe('installing never escalates', () => {
  it('only grants the Discord bits whose Klang permissions the installer has', () => {
    const mine = Permission.VIEW_CHANNEL | Permission.SEND_MESSAGES | Permission.VIDEO;
    const grantable = grantableDiscordPermissions(mine);
    expect(grantable & DiscordPermission.SEND_MESSAGES).not.toBe(0n);
    expect(grantable & DiscordPermission.VIEW_CHANNEL).not.toBe(0n);
    // STREAM needs camera and screen sharing: only one of them isn't enough.
    expect(grantable & DiscordPermission.STREAM).toBe(0n);
    expect(grantable & DiscordPermission.ADMINISTRATOR).toBe(0n);
    expect(grantable & DiscordPermission.BAN_MEMBERS).toBe(0n);
    // Bits without an equivalent grant nothing: always grantable.
    expect(grantable & DiscordPermission.EMBED_LINKS).not.toBe(0n);
    // What it grants, translated, is within what the installer has.
    expect(fromDiscordPermissions(grantable) & ~mine).toBe(0n);
  });

  it('lets an administrator give everything', () => {
    expect(grantableDiscordPermissions(Permission.ADMINISTRATOR)).toBe(ALL_DISCORD_PERMISSIONS);
    expect(grantableDiscordPermissions(ALL_PERMISSIONS)).toBe(ALL_DISCORD_PERMISSIONS);
  });

  it('keeps the untranslated bits apart (they grant nothing)', () => {
    const asked = DiscordPermission.SEND_MESSAGES | DiscordPermission.EMBED_LINKS;
    expect(untranslatedDiscordPermissions(asked)).toBe(DiscordPermission.EMBED_LINKS);
    expect(fromDiscordPermissions(untranslatedDiscordPermissions(ALL_DISCORD_PERMISSIONS))).toBe(
      0n,
    );
  });
});

describe('the install link', () => {
  it('reads Discord’s parameters', () => {
    const query = authorizeQuerySchema.parse({
      client_id: '1323802873036800123',
      scope: 'bot applications.commands',
      permissions: '2048',
      guild_id: '42',
      disable_guild_select: 'true',
      response_type: 'code',
    });
    expect(query.scope).toEqual(['bot', 'applications.commands']);
    expect(query.disable_guild_select).toBe(true);
    expect(authorizeQuerySchema.parse({ client_id: '1' }).scope).toEqual(['bot']);
    expect(authorizeQuerySchema.safeParse({ client_id: '1', scope: 'identify' }).success).toBe(
      false,
    );
    expect(
      authorizeQuerySchema.safeParse({ client_id: '1', permissions: '99999999999999999999' })
        .success,
    ).toBe(false);
  });

  it('carries the compatible id', () => {
    expect(compatIdOf(5n)).toBe((5n + COMPAT_ID_OFFSET).toString());
    const link = installLink('https://app.klang.gg/', { compatId: '123' }, 3072n);
    expect(link).toBe(
      'https://app.klang.gg/oauth2/authorize?client_id=123&scope=bot&permissions=3072',
    );
  });
});

describe('editing an application', () => {
  it('is a closed schema: presences can’t be asked for', () => {
    expect(updateApplicationSchema.safeParse({ intents: { presences: true } }).success).toBe(false);
    expect(updateApplicationSchema.safeParse({ other: 1 }).success).toBe(false);
    expect(updateApplicationSchema.safeParse({}).success).toBe(false);
    expect(updateApplicationSchema.parse({ username: ' Lumen.Bot ' })).toEqual({
      username: 'lumen.bot',
    });
  });
});
