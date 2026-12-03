/**
 * AutoMod through `/api/v10` (Klang 0.0.27, U12; docs/12, 12.9, "El bloque 6"): Discord's rules
 * and Klang's, both ways, and the events.
 *
 * Klang's AutoMod (docs/02) was modelled on Discord's, so most of it maps one to one:
 *
 * | Discord | Klang |
 * |---|---|
 * | trigger `KEYWORD` (1): `keyword_filter`, `allow_list` | `keyword`: `keywords`, `allow` (the same `*` rules, 1000 × 60 and 100) |
 * | trigger `MENTION_SPAM` (5): `mention_total_limit` | `mention_spam`: `maxMentions` (1-50) |
 * | action `BLOCK_MESSAGE` (1) | `block` |
 * | action `SEND_ALERT_MESSAGE` (2): `channel_id` | `alert`: `channelId` |
 * | action `TIMEOUT` (3): `duration_seconds` | `timeout`: `durationSeconds` (up to 28 days) |
 * | `exempt_roles` (20), `exempt_channels` (50), `enabled` | the same |
 *
 * What doesn't fit is refused with a `50035` that says why, never dropped silently: the triggers
 * `SPAM` (3), `KEYWORD_PRESET` (4) and `MEMBER_PROFILE` (6), `regex_patterns`, `presets`,
 * `mention_raid_protection_enabled: true` (Klang's raid protection is a server setting), the
 * action `BLOCK_MEMBER_INTERACTION` (4), a block's `custom_message`, an `event_type` other than
 * `MESSAGE_SEND` (1), and a name over Klang's 60 characters. Klang's own rule types (`links`,
 * `invites`) have no trigger in Discord: bots don't see them (`toApiAutoModRule` is `null`).
 */
import {
  automodRuleInputSchema,
  type AutomodAction,
  type AutomodRule,
  type AutomodRuleType,
  type ValidatedAutomodRule,
} from '@klang/shared';
import type {
  APIAutoModerationAction,
  APIAutoModerationRule,
  AutoModerationRuleEventType,
  GatewayAutoModerationActionExecutionDispatchData,
} from 'discord-api-types/v10';
import { z } from 'zod';

import {
  compatId,
  internalIdString,
  roleIdFromApi,
  roleIdToApi,
  type GuildIdContext,
} from './ids.js';

/** Discord's trigger types. */
export const ApiAutoModTrigger = {
  KEYWORD: 1,
  SPAM: 3,
  KEYWORD_PRESET: 4,
  MENTION_SPAM: 5,
  MEMBER_PROFILE: 6,
} as const;

/** Discord's action types. */
export const ApiAutoModAction = {
  BLOCK_MESSAGE: 1,
  SEND_ALERT_MESSAGE: 2,
  TIMEOUT: 3,
  BLOCK_MEMBER_INTERACTION: 4,
} as const;

/** The only event Klang's rules look at: a message being sent (or edited). */
const MESSAGE_SEND = 1;

/** Klang's rule types that have a Discord trigger, and back. */
const TRIGGER_OF: Partial<Record<AutomodRuleType, number>> = {
  keyword: ApiAutoModTrigger.KEYWORD,
  mention_spam: ApiAutoModTrigger.MENTION_SPAM,
};
const TYPE_OF: Readonly<Record<number, AutomodRuleType>> = {
  [ApiAutoModTrigger.KEYWORD]: 'keyword',
  [ApiAutoModTrigger.MENTION_SPAM]: 'mention_spam',
};
const UNSUPPORTED_TRIGGERS: Readonly<Record<number, string>> = {
  [ApiAutoModTrigger.SPAM]: 'Klang’s AutoMod has no spam trigger.',
  [ApiAutoModTrigger.KEYWORD_PRESET]: 'Klang’s AutoMod has no preset word lists.',
  [ApiAutoModTrigger.MEMBER_PROFILE]: 'Klang’s AutoMod doesn’t check member profiles.',
};

/** Whether bots see a rule of this type (Klang's `links` and `invites` have no Discord pair). */
export function isApiAutoModRuleType(type: AutomodRuleType): boolean {
  return TRIGGER_OF[type] !== undefined;
}

/** The Discord trigger of a Klang rule type, or `null` if it has none. */
export function apiAutoModTriggerOf(type: AutomodRuleType): number | null {
  return TRIGGER_OF[type] ?? null;
}

// --- Out ------------------------------------------------------------------------------------

/** An action as Discord's. */
export function toApiAutoModAction(action: AutomodAction): APIAutoModerationAction {
  switch (action.type) {
    case 'block':
      return { type: ApiAutoModAction.BLOCK_MESSAGE, metadata: {} };
    case 'alert':
      return {
        type: ApiAutoModAction.SEND_ALERT_MESSAGE,
        metadata: { channel_id: compatId(action.channelId) },
      };
    case 'timeout':
      return {
        type: ApiAutoModAction.TIMEOUT,
        metadata: { duration_seconds: action.durationSeconds },
      };
  }
}

/**
 * A Klang rule as Discord's, or `null` for one of Klang's own types (`links`, `invites`), which
 * bots don't see. Who created it: its creator, or the server's owner if that account is gone
 * (Discord's field can't be empty).
 */
export function toApiAutoModRule(
  context: GuildIdContext & { readonly ownerId: string | null },
  rule: AutomodRule,
): APIAutoModerationRule | null {
  const trigger = apiAutoModTriggerOf(rule.type);
  if (trigger === null) return null;
  const metadata =
    rule.type === 'keyword'
      ? {
          keyword_filter: [...(rule.config.keywords ?? [])],
          regex_patterns: [],
          allow_list: [...(rule.config.allow ?? [])],
        }
      : {
          mention_total_limit: rule.config.maxMentions ?? 0,
          mention_raid_protection_enabled: false,
        };
  return {
    id: compatId(rule.id),
    guild_id: compatId(rule.guildId),
    name: rule.name,
    creator_id: compatId(rule.createdBy ?? context.ownerId ?? rule.guildId),
    event_type: MESSAGE_SEND as AutoModerationRuleEventType,
    trigger_type: trigger,
    trigger_metadata: metadata,
    actions: rule.actions.map(toApiAutoModAction),
    enabled: rule.enabled,
    exempt_roles: rule.exemptRoleIds.map((id) => roleIdToApi(context, id)),
    exempt_channels: rule.exemptChannelIds.map((id) => compatId(id)),
  };
}

// --- In -------------------------------------------------------------------------------------

const apiIdText = z.union([z.string(), z.number()]);

const apiActionSchema = z.object({
  type: z.number().int(),
  metadata: z
    .object({
      channel_id: apiIdText.nullish(),
      duration_seconds: z.number().int().nullish(),
      custom_message: z.string().nullish(),
    })
    .nullish(),
});

const apiTriggerMetadataSchema = z.object({
  keyword_filter: z.array(z.string()).nullish(),
  regex_patterns: z.array(z.string()).nullish(),
  presets: z.array(z.number()).nullish(),
  allow_list: z.array(z.string()).nullish(),
  mention_total_limit: z.number().int().nullish(),
  mention_raid_protection_enabled: z.boolean().nullish(),
});

/** What a bot sends to create a rule or change one (all optional: the route says what's needed). */
export const apiAutoModRuleBodySchema = z.object({
  name: z.string().optional(),
  event_type: z.number().int().optional(),
  trigger_type: z.number().int().optional(),
  trigger_metadata: apiTriggerMetadataSchema.nullish(),
  actions: z.array(apiActionSchema).optional(),
  enabled: z.boolean().optional(),
  exempt_roles: z.array(apiIdText).optional(),
  exempt_channels: z.array(apiIdText).optional(),
});
export type ApiAutoModRuleBody = z.output<typeof apiAutoModRuleBodySchema>;

/** A problem with a body, on Discord's path. */
export interface AutoModIssue {
  readonly path: (string | number)[];
  readonly message: string;
}

export type AutoModRuleResult =
  | { readonly ok: true; readonly rule: ValidatedAutomodRule }
  | { readonly ok: false; readonly issues: AutoModIssue[] };

/** Where a problem of Klang's rule goes in Discord's body. */
function apiPathOf(path: readonly PropertyKey[]): (string | number)[] {
  const [first, second, third] = path;
  const keep = (rest: readonly PropertyKey[]) =>
    rest.map((key) => (typeof key === 'number' ? key : String(key)));
  switch (first) {
    case 'config':
      if (second === 'keywords')
        return ['trigger_metadata', 'keyword_filter', ...keep(path.slice(2))];
      if (second === 'allow') return ['trigger_metadata', 'allow_list', ...keep(path.slice(2))];
      if (second === 'maxMentions') return ['trigger_metadata', 'mention_total_limit'];
      return ['trigger_metadata'];
    case 'actions':
      if (typeof second === 'number') {
        if (third === 'channelId') return ['actions', second, 'metadata', 'channel_id'];
        if (third === 'durationSeconds') {
          return ['actions', second, 'metadata', 'duration_seconds'];
        }
        return ['actions', second];
      }
      return ['actions'];
    case 'exemptRoleIds':
      return ['exempt_roles', ...keep(path.slice(1))];
    case 'exemptChannelIds':
      return ['exempt_channels', ...keep(path.slice(1))];
    case 'type':
      return ['trigger_type'];
    default:
      return path.length === 0 ? ['name'] : keep(path);
  }
}

/** A Discord action → Klang's, or a problem. */
function actionFromApi(
  action: z.output<typeof apiActionSchema>,
  index: number,
  issues: AutoModIssue[],
): AutomodAction | null {
  const metadata = action.metadata ?? {};
  switch (action.type) {
    case ApiAutoModAction.BLOCK_MESSAGE:
      if ((metadata.custom_message ?? '') !== '') {
        issues.push({
          path: ['actions', index, 'metadata', 'custom_message'],
          message: 'Klang tells the writer which rule stopped them: it has no custom message.',
        });
      }
      return { type: 'block' };
    case ApiAutoModAction.SEND_ALERT_MESSAGE: {
      const channelId =
        metadata.channel_id === null || metadata.channel_id === undefined
          ? null
          : internalIdString(metadata.channel_id);
      if (channelId === null) {
        issues.push({
          path: ['actions', index, 'metadata', 'channel_id'],
          message: 'An alert needs its channel.',
        });
        return null;
      }
      return { type: 'alert', channelId };
    }
    case ApiAutoModAction.TIMEOUT:
      return { type: 'timeout', durationSeconds: metadata.duration_seconds ?? 0 };
    case ApiAutoModAction.BLOCK_MEMBER_INTERACTION:
      issues.push({
        path: ['actions', index, 'type'],
        message: 'Klang’s AutoMod checks messages only: it can’t block a member’s interactions.',
      });
      return null;
    default:
      issues.push({ path: ['actions', index, 'type'], message: 'Not an action Klang knows.' });
      return null;
  }
}

/** A Klang rule as the input it would be created with (to merge a `PATCH` over it). */
function inputOf(rule: AutomodRule) {
  return {
    name: rule.name,
    type: rule.type,
    enabled: rule.enabled,
    config:
      rule.type === 'keyword'
        ? { keywords: rule.config.keywords ?? [], allow: rule.config.allow ?? [] }
        : rule.type === 'mention_spam'
          ? { maxMentions: rule.config.maxMentions ?? 1 }
          : rule.type === 'links'
            ? { allowedDomains: rule.config.allowedDomains ?? [] }
            : {},
    actions: rule.actions,
    exemptRoleIds: rule.exemptRoleIds,
    exemptChannelIds: rule.exemptChannelIds,
  };
}

/**
 * A bot's rule in Klang's terms, validated whole with Klang's own schema
 * (`automodRuleInputSchema`, the same as the app's): to create one (`current` null: the trigger
 * is required, and `enabled` is `false` unless it's sent, as in Discord) or to change one
 * (`current`: what isn't sent stays; the trigger doesn't change).
 */
export function autoModRuleFromApi(
  context: GuildIdContext,
  body: ApiAutoModRuleBody,
  current: AutomodRule | null,
): AutoModRuleResult {
  const issues: AutoModIssue[] = [];

  if (body.event_type !== undefined && body.event_type !== MESSAGE_SEND) {
    issues.push({ path: ['event_type'], message: 'Klang’s AutoMod checks messages only (1).' });
  }

  let type: AutomodRuleType | null = current?.type ?? null;
  if (current === null) {
    const trigger = body.trigger_type;
    if (trigger === undefined) {
      issues.push({ path: ['trigger_type'], message: 'A rule needs its trigger.' });
    } else if (TYPE_OF[trigger] !== undefined) {
      type = TYPE_OF[trigger] ?? null;
    } else {
      issues.push({
        path: ['trigger_type'],
        message: UNSUPPORTED_TRIGGERS[trigger] ?? 'Not a trigger Klang knows.',
      });
    }
    if (body.name === undefined) issues.push({ path: ['name'], message: 'A rule needs a name.' });
    if (body.actions === undefined) {
      issues.push({ path: ['actions'], message: 'A rule needs its actions.' });
    }
  } else if (
    body.trigger_type !== undefined &&
    body.trigger_type !== apiAutoModTriggerOf(current.type)
  ) {
    issues.push({ path: ['trigger_type'], message: 'A rule’s trigger can’t change.' });
  }

  const metadata = body.trigger_metadata ?? null;
  if ((metadata?.regex_patterns?.length ?? 0) > 0) {
    issues.push({
      path: ['trigger_metadata', 'regex_patterns'],
      message: 'Klang’s AutoMod takes words and phrases with *, not regular expressions.',
    });
  }
  if ((metadata?.presets?.length ?? 0) > 0) {
    issues.push({
      path: ['trigger_metadata', 'presets'],
      message: 'Klang’s AutoMod has no preset word lists.',
    });
  }
  if (metadata?.mention_raid_protection_enabled === true) {
    issues.push({
      path: ['trigger_metadata', 'mention_raid_protection_enabled'],
      message: 'Klang’s raid protection is a server setting, not part of a rule.',
    });
  }

  const actions =
    body.actions?.flatMap((action, index) => {
      const converted = actionFromApi(action, index, issues);
      return converted === null ? [] : [converted];
    }) ?? null;

  const exemptRoleIds =
    body.exempt_roles?.map((raw, index) => {
      const id = roleIdFromApi(context, raw);
      if (id === null) issues.push({ path: ['exempt_roles', index], message: 'Not a valid ID.' });
      return id ?? '';
    }) ?? null;
  const exemptChannelIds =
    body.exempt_channels?.map((raw, index) => {
      const id = internalIdString(raw);
      if (id === null) {
        issues.push({ path: ['exempt_channels', index], message: 'Not a valid ID.' });
      }
      return id ?? '';
    }) ?? null;

  if (issues.length > 0 || type === null) return { ok: false, issues };

  const base = current === null ? null : inputOf(current);
  let config: Record<string, unknown> = base?.config ?? {};
  if (metadata !== null) {
    config =
      type === 'keyword'
        ? {
            keywords: metadata.keyword_filter ?? config['keywords'] ?? [],
            allow: metadata.allow_list ?? config['allow'] ?? [],
          }
        : {
            ...(metadata.mention_total_limit === null || metadata.mention_total_limit === undefined
              ? config
              : { maxMentions: metadata.mention_total_limit }),
          };
  }
  const candidate = {
    name: body.name ?? base?.name,
    type,
    enabled: body.enabled ?? base?.enabled ?? false,
    config,
    actions: actions ?? base?.actions,
    exemptRoleIds: exemptRoleIds ?? base?.exemptRoleIds ?? [],
    exemptChannelIds: exemptChannelIds ?? base?.exemptChannelIds ?? [],
  };
  const parsed = automodRuleInputSchema.safeParse(candidate);
  if (parsed.success) return { ok: true, rule: parsed.data };
  return {
    ok: false,
    issues: parsed.error.issues.map((issue) => ({
      path: apiPathOf(issue.path),
      message: issue.message,
    })),
  };
}

// --- The execution event ----------------------------------------------------------------------

/** What Klang tells the bot gateway when a rule's action runs (docs/03, AutoMod for bots). */
export interface AutoModExecution {
  readonly guildId: string;
  readonly channelId: string;
  readonly userId: string;
  readonly ruleId: string;
  readonly ruleType: AutomodRuleType;
  readonly action: AutomodAction;
  /** What the person wrote. */
  readonly content: string;
  /** What matched: for a keyword rule, the rule's word or phrase (with its asterisks), or empty. */
  readonly match: string;
}

/**
 * `AUTO_MODERATION_ACTION_EXECUTION`, or `null` for a rule bots don't see. `content` only with
 * `MESSAGE_CONTENT`, as in Discord. `matched_keyword` is the rule's word that matched; Klang
 * doesn't keep the exact piece of text, so `matched_content` is `null`. There's no `message_id`
 * (the check runs before the message exists) nor `alert_system_message_id` (the alert is
 * written after).
 */
export function toApiAutoModExecution(
  execution: AutoModExecution,
  withContent: boolean,
): GatewayAutoModerationActionExecutionDispatchData | null {
  const trigger = apiAutoModTriggerOf(execution.ruleType);
  if (trigger === null) return null;
  return {
    guild_id: compatId(execution.guildId),
    action: toApiAutoModAction(execution.action),
    rule_id: compatId(execution.ruleId),
    rule_trigger_type: trigger,
    user_id: compatId(execution.userId),
    channel_id: compatId(execution.channelId),
    content: withContent ? execution.content : '',
    matched_keyword: execution.ruleType === 'keyword' ? execution.match : null,
    matched_content: null,
  };
}
