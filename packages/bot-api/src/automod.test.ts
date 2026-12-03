import type { AutomodRule } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import {
  apiAutoModRuleBodySchema,
  autoModRuleFromApi,
  isApiAutoModRuleType,
  toApiAutoModExecution,
  toApiAutoModRule,
} from './automod.js';
import { compatId } from './ids.js';
import { receivesEvent, ApiIntent } from './intents.js';
import { CHANNEL_ID, CONTEXT, EVERYONE_ID, GUILD_ID, MOD_ROLE_ID } from './testing/fixtures.js';

const OWNER = '4000';

function rule(extra: Partial<AutomodRule> = {}): AutomodRule {
  return {
    id: '4100',
    guildId: GUILD_ID,
    name: 'No swearing',
    type: 'keyword',
    enabled: true,
    config: { keywords: ['bad*'], allow: ['badge'] },
    actions: [{ type: 'block' }, { type: 'alert', channelId: CHANNEL_ID }],
    exemptRoleIds: [EVERYONE_ID, MOD_ROLE_ID],
    exemptChannelIds: [CHANNEL_ID],
    createdBy: '4001',
    createdAt: '2026-11-26T00:00:00.000Z',
    updatedAt: '2026-11-26T00:00:00.000Z',
    ...extra,
  };
}

const parse = (body: unknown) => apiAutoModRuleBodySchema.parse(body);

describe('AutoMod rules out', () => {
  it('a keyword rule in Discord’s shape: trigger 1, its metadata, actions and exemptions', () => {
    expect(toApiAutoModRule({ ...CONTEXT, ownerId: OWNER }, rule())).toEqual({
      id: compatId('4100'),
      guild_id: compatId(GUILD_ID),
      name: 'No swearing',
      creator_id: compatId('4001'),
      event_type: 1,
      trigger_type: 1,
      trigger_metadata: { keyword_filter: ['bad*'], regex_patterns: [], allow_list: ['badge'] },
      actions: [
        { type: 1, metadata: {} },
        { type: 2, metadata: { channel_id: compatId(CHANNEL_ID) } },
      ],
      enabled: true,
      // `@everyone` is the guild's id, as in Discord.
      exempt_roles: [compatId(GUILD_ID), compatId(MOD_ROLE_ID)],
      exempt_channels: [compatId(CHANNEL_ID)],
    });
  });

  it('mention spam is trigger 5; a gone creator is the owner; links and invites don’t go', () => {
    const spam = toApiAutoModRule(
      { ...CONTEXT, ownerId: OWNER },
      rule({
        type: 'mention_spam',
        config: { maxMentions: 5 },
        actions: [{ type: 'timeout', durationSeconds: 60 }],
        createdBy: null,
      }),
    );
    expect(spam).toMatchObject({
      trigger_type: 5,
      trigger_metadata: { mention_total_limit: 5, mention_raid_protection_enabled: false },
      actions: [{ type: 3, metadata: { duration_seconds: 60 } }],
      creator_id: compatId(OWNER),
    });
    expect(toApiAutoModRule({ ...CONTEXT, ownerId: OWNER }, rule({ type: 'links' }))).toBeNull();
    expect(toApiAutoModRule({ ...CONTEXT, ownerId: OWNER }, rule({ type: 'invites' }))).toBeNull();
    expect(isApiAutoModRuleType('keyword')).toBe(true);
    expect(isApiAutoModRuleType('invites')).toBe(false);
  });
});

describe('AutoMod rules in', () => {
  const create = {
    name: 'Words',
    event_type: 1,
    trigger_type: 1,
    trigger_metadata: { keyword_filter: ['*spam*'], allow_list: [] },
    actions: [
      { type: 1 },
      { type: 2, metadata: { channel_id: compatId(CHANNEL_ID) } },
      { type: 3, metadata: { duration_seconds: 300 } },
    ],
    exempt_roles: [compatId(GUILD_ID)],
    exempt_channels: [compatId(CHANNEL_ID)],
  };

  it('a Discord rule → Klang’s, disabled unless it says so, ids internal and @everyone mapped', () => {
    const result = autoModRuleFromApi(CONTEXT, parse(create), null);
    expect(result).toEqual({
      ok: true,
      rule: {
        name: 'Words',
        type: 'keyword',
        enabled: false,
        config: { keywords: ['*spam*'], allow: [] },
        actions: [
          { type: 'block' },
          { type: 'alert', channelId: CHANNEL_ID },
          { type: 'timeout', durationSeconds: 300 },
        ],
        exemptRoleIds: [EVERYONE_ID],
        exemptChannelIds: [CHANNEL_ID],
      },
    });
  });

  it('what Klang doesn’t have is a problem on its Discord path', () => {
    const problems = (body: Record<string, unknown>, current: AutomodRule | null = null) => {
      const result = autoModRuleFromApi(CONTEXT, parse({ ...create, ...body }), current);
      return result.ok ? [] : result.issues.map((issue) => issue.path.join('.'));
    };
    expect(problems({ trigger_type: 3 })).toEqual(['trigger_type']);
    expect(problems({ trigger_type: 4 })).toEqual(['trigger_type']);
    expect(problems({ trigger_type: 6 })).toEqual(['trigger_type']);
    expect(problems({ event_type: 2 })).toEqual(['event_type']);
    expect(
      problems({ trigger_metadata: { keyword_filter: ['a'], regex_patterns: ['^a+$'] } }),
    ).toEqual(['trigger_metadata.regex_patterns']);
    expect(problems({ trigger_metadata: { presets: [1] } })).toEqual(['trigger_metadata.presets']);
    expect(problems({ actions: [{ type: 4 }] })).toEqual(['actions.0.type']);
    expect(problems({ actions: [{ type: 1, metadata: { custom_message: 'No!' } }] })).toEqual([
      'actions.0.metadata.custom_message',
    ]);
    expect(problems({ name: 'x'.repeat(61) })).toEqual(['name']);
    // Klang's own checks, on Discord's paths.
    expect(problems({ trigger_metadata: { keyword_filter: [] } })).toEqual([
      'trigger_metadata.keyword_filter',
    ]);
    expect(problems({ trigger_metadata: { keyword_filter: ['a*b'] } })).toEqual([
      'trigger_metadata.keyword_filter.0',
    ]);
    expect(problems({ actions: [{ type: 3, metadata: { duration_seconds: 0 } }] })).toEqual([
      'actions.0.metadata.duration_seconds',
    ]);
    expect(
      problems({
        trigger_type: 5,
        trigger_metadata: { mention_total_limit: 5, mention_raid_protection_enabled: true },
      }),
    ).toEqual(['trigger_metadata.mention_raid_protection_enabled']);
    expect(problems({ trigger_type: undefined })).toEqual(['trigger_type']);
  });

  it('a change: what isn’t sent stays (inside trigger_metadata too), the trigger doesn’t change', () => {
    const current = rule();
    const renamed = autoModRuleFromApi(
      CONTEXT,
      parse({ name: 'Renamed', enabled: false }),
      current,
    );
    expect(renamed).toMatchObject({
      ok: true,
      rule: {
        name: 'Renamed',
        enabled: false,
        type: 'keyword',
        config: { keywords: ['bad*'], allow: ['badge'] },
        exemptRoleIds: [EVERYONE_ID, MOD_ROLE_ID],
      },
    });
    const words = autoModRuleFromApi(
      CONTEXT,
      parse({ trigger_metadata: { keyword_filter: ['worse'] } }),
      current,
    );
    expect(words).toMatchObject({
      ok: true,
      rule: { config: { keywords: ['worse'], allow: ['badge'] } },
    });
    const changed = autoModRuleFromApi(CONTEXT, parse({ trigger_type: 5 }), current);
    expect(changed.ok).toBe(false);
  });
});

describe('the execution event', () => {
  const execution = {
    guildId: GUILD_ID,
    channelId: CHANNEL_ID,
    userId: '4002',
    ruleId: '4100',
    ruleType: 'keyword' as const,
    action: { type: 'block' as const },
    content: 'this is bad',
    match: 'bad',
  };

  it('the content only with MESSAGE_CONTENT, the rule’s word always; a Klang-only rule, nothing', () => {
    expect(toApiAutoModExecution(execution, true)).toEqual({
      guild_id: compatId(GUILD_ID),
      action: { type: 1, metadata: {} },
      rule_id: compatId('4100'),
      rule_trigger_type: 1,
      user_id: compatId('4002'),
      channel_id: compatId(CHANNEL_ID),
      content: 'this is bad',
      matched_keyword: 'bad',
      matched_content: null,
    });
    expect(toApiAutoModExecution(execution, false)).toMatchObject({
      content: '',
      matched_keyword: 'bad',
      matched_content: null,
    });
    expect(toApiAutoModExecution({ ...execution, ruleType: 'links' }, true)).toBeNull();
  });

  it('each event with its intent', () => {
    expect(
      receivesEvent(ApiIntent.AUTO_MODERATION_CONFIGURATION, 'AUTO_MODERATION_RULE_CREATE'),
    ).toBe(true);
    expect(receivesEvent(ApiIntent.GUILDS, 'AUTO_MODERATION_RULE_DELETE')).toBe(false);
    expect(
      receivesEvent(ApiIntent.AUTO_MODERATION_EXECUTION, 'AUTO_MODERATION_ACTION_EXECUTION'),
    ).toBe(true);
    expect(
      receivesEvent(ApiIntent.AUTO_MODERATION_CONFIGURATION, 'AUTO_MODERATION_ACTION_EXECUTION'),
    ).toBe(false);
  });
});
