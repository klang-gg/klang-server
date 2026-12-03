/**
 * The audit log as bots read it (`GET /guilds/{id}/audit-logs`, Klang 0.0.26, U19; docs/12, 14.4,
 * D.5): Klang's rows (`audit_logs`, docs/02) as Discord's entries. Klang names its actions with
 * words and keeps what changed as `{ field: { before, after } }`; Discord numbers them and keeps
 * `[{ key, old_value, new_value }]`. Each Klang action goes to the Discord one that means the
 * same, with the changes Klang keeps under Discord's keys (ids compatible, bits translated).
 *
 * What has no pair in Discord (tickets, role panels, a voice channel's status, the raid
 * protection's pauses and alerts, importing a template, a message the AutoMod blocked) isn't
 * listed: `AUDIT_UNMAPPED_ACTIONS`, documented in docs.klang.gg's differences. The route filters
 * them out in the query, so pages stay full.
 */
import { VERIFICATION_LEVELS, type VerificationLevel } from '@klang/shared';
import { z } from 'zod';

import { imageHash } from './cdn.js';
import { compatId, roleIdToApi, type GuildIdContext } from './ids.js';
import { permissionString, toDiscordBits } from './permissions.js';
import { apiIdSchema } from './schemas.js';
import { toApiVerificationLevel } from './types.js';

/** Discord's audit log event numbers that Klang writes (`AuditLogEvent`). */
export const ApiAuditLogEvent = {
  GUILD_UPDATE: 1,
  CHANNEL_CREATE: 10,
  CHANNEL_UPDATE: 11,
  CHANNEL_DELETE: 12,
  CHANNEL_OVERWRITE_UPDATE: 14,
  CHANNEL_OVERWRITE_DELETE: 15,
  MEMBER_KICK: 20,
  MEMBER_BAN_ADD: 22,
  MEMBER_BAN_REMOVE: 23,
  MEMBER_UPDATE: 24,
  MEMBER_ROLE_UPDATE: 25,
  MEMBER_MOVE: 26,
  MEMBER_DISCONNECT: 27,
  BOT_ADD: 28,
  ROLE_CREATE: 30,
  ROLE_UPDATE: 31,
  ROLE_DELETE: 32,
  INVITE_CREATE: 40,
  INVITE_DELETE: 42,
  WEBHOOK_CREATE: 50,
  WEBHOOK_UPDATE: 51,
  WEBHOOK_DELETE: 52,
  EMOJI_CREATE: 60,
  EMOJI_UPDATE: 61,
  EMOJI_DELETE: 62,
  STICKER_CREATE: 90,
  STICKER_UPDATE: 91,
  STICKER_DELETE: 92,
  THREAD_UPDATE: 111,
  THREAD_DELETE: 112,
  AUTO_MODERATION_RULE_CREATE: 140,
  AUTO_MODERATION_RULE_UPDATE: 141,
  AUTO_MODERATION_RULE_DELETE: 142,
} as const;

/**
 * Each Klang action and the Discord event it reads as. `overwrite_update` is both setting one
 * (14) and removing one (15): a row whose `changes.overwrite.after` is `null` is a removal.
 */
export const AUDIT_ACTION_EVENTS = {
  guild_update: ApiAuditLogEvent.GUILD_UPDATE,
  guild_safety_update: ApiAuditLogEvent.GUILD_UPDATE,
  guild_owner_transfer: ApiAuditLogEvent.GUILD_UPDATE,
  channel_create: ApiAuditLogEvent.CHANNEL_CREATE,
  channel_update: ApiAuditLogEvent.CHANNEL_UPDATE,
  channel_delete: ApiAuditLogEvent.CHANNEL_DELETE,
  overwrite_update: ApiAuditLogEvent.CHANNEL_OVERWRITE_UPDATE,
  member_kick: ApiAuditLogEvent.MEMBER_KICK,
  bot_remove: ApiAuditLogEvent.MEMBER_KICK,
  member_ban: ApiAuditLogEvent.MEMBER_BAN_ADD,
  member_unban: ApiAuditLogEvent.MEMBER_BAN_REMOVE,
  member_update: ApiAuditLogEvent.MEMBER_UPDATE,
  member_timeout: ApiAuditLogEvent.MEMBER_UPDATE,
  member_voice_update: ApiAuditLogEvent.MEMBER_UPDATE,
  member_role_update: ApiAuditLogEvent.MEMBER_ROLE_UPDATE,
  member_move: ApiAuditLogEvent.MEMBER_MOVE,
  member_disconnect: ApiAuditLogEvent.MEMBER_DISCONNECT,
  bot_add: ApiAuditLogEvent.BOT_ADD,
  role_create: ApiAuditLogEvent.ROLE_CREATE,
  role_update: ApiAuditLogEvent.ROLE_UPDATE,
  role_delete: ApiAuditLogEvent.ROLE_DELETE,
  invite_create: ApiAuditLogEvent.INVITE_CREATE,
  invite_delete: ApiAuditLogEvent.INVITE_DELETE,
  webhook_create: ApiAuditLogEvent.WEBHOOK_CREATE,
  webhook_update: ApiAuditLogEvent.WEBHOOK_UPDATE,
  webhook_delete: ApiAuditLogEvent.WEBHOOK_DELETE,
  emoji_create: ApiAuditLogEvent.EMOJI_CREATE,
  emoji_update: ApiAuditLogEvent.EMOJI_UPDATE,
  emoji_delete: ApiAuditLogEvent.EMOJI_DELETE,
  sticker_create: ApiAuditLogEvent.STICKER_CREATE,
  sticker_update: ApiAuditLogEvent.STICKER_UPDATE,
  sticker_delete: ApiAuditLogEvent.STICKER_DELETE,
  thread_update: ApiAuditLogEvent.THREAD_UPDATE,
  thread_delete: ApiAuditLogEvent.THREAD_DELETE,
  automod_rule_create: ApiAuditLogEvent.AUTO_MODERATION_RULE_CREATE,
  automod_rule_update: ApiAuditLogEvent.AUTO_MODERATION_RULE_UPDATE,
  automod_rule_delete: ApiAuditLogEvent.AUTO_MODERATION_RULE_DELETE,
} as const satisfies Record<string, number>;

export type MappedAuditAction = keyof typeof AUDIT_ACTION_EVENTS;

/**
 * Klang's actions with no pair in Discord: not listed to bots. `automod_block` has one (143), but
 * Discord's entry needs the rule's trigger type and channel, which the row doesn't keep.
 */
export const AUDIT_UNMAPPED_ACTIONS = [
  'guild_import',
  'guild_joins_pause',
  'guild_joins_resume',
  'guild_raid_alert',
  'automod_block',
  'role_panel_create',
  'role_panel_update',
  'role_panel_delete',
  'voice_channel_status_update',
  'ticket_panel_create',
  'ticket_panel_update',
  'ticket_panel_delete',
  'ticket_open',
  'ticket_claim',
  'ticket_close',
  'ticket_reopen',
  'ticket_delete',
  'ticket_member_add',
  'ticket_member_remove',
  'ticket_transfer',
] as const;

const EVENTS_BY_NUMBER = new Map<number, MappedAuditAction[]>();
for (const [action, event] of Object.entries(AUDIT_ACTION_EVENTS) as [
  MappedAuditAction,
  number,
][]) {
  EVENTS_BY_NUMBER.set(event, [...(EVENTS_BY_NUMBER.get(event) ?? []), action]);
}

/** The Klang actions a Discord `action_type` reads (15 too: the removals of `overwrite_update`). */
export function auditActionsFor(actionType: number): MappedAuditAction[] {
  if (actionType === ApiAuditLogEvent.CHANNEL_OVERWRITE_DELETE) return ['overwrite_update'];
  return EVENTS_BY_NUMBER.get(actionType) ?? [];
}

/** Every Klang action a bot can read. */
export const MAPPED_AUDIT_ACTIONS = Object.keys(AUDIT_ACTION_EVENTS) as MappedAuditAction[];

/** `GET /guilds/{id}/audit-logs`: by `before` or `after`, an actor, an action; 1-100, 50. */
export const auditLogQuerySchema = z.object({
  user_id: apiIdSchema.optional(),
  action_type: z.coerce.number().int().min(1).max(1000).optional(),
  before: apiIdSchema.optional(),
  after: apiIdSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

// --- The entries ---------------------------------------------------------------------------

/** A row of `audit_logs` as the converter takes it (ids as text). */
export interface AuditRowSource {
  readonly id: string;
  readonly actorId: string | null;
  readonly action: string;
  readonly targetId: string | null;
  readonly changes: Record<string, { before: unknown; after: unknown }> | null;
}

/** What the converter needs of the server: its ids, and its roles' names (for `$add`). */
export interface AuditContext extends GuildIdContext {
  readonly roles: ReadonlyMap<string, string>;
}

export interface ApiAuditLogChange {
  key: string;
  old_value?: unknown;
  new_value?: unknown;
}

export interface ApiAuditLogEntry {
  id: string;
  user_id: string | null;
  target_id: string | null;
  action_type: number;
  changes?: ApiAuditLogChange[];
  options?: Record<string, string>;
  reason?: string;
}

interface Diff {
  before: unknown;
  after: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function idOrNull(value: unknown): string | null {
  return typeof value === 'string' && /^\d{1,20}$/.test(value) ? compatId(value) : null;
}

function change(key: string, before: unknown, after: unknown): ApiAuditLogChange {
  return {
    key,
    ...(before === null || before === undefined ? {} : { old_value: before }),
    ...(after === null || after === undefined ? {} : { new_value: after }),
  };
}

/** Klang's channel fields (`fields.after`) under Discord's keys. */
const CHANNEL_KEYS: Record<string, string> = {
  name: 'name',
  topic: 'topic',
  nsfw: 'nsfw',
  rateLimitPerUser: 'rate_limit_per_user',
  userLimit: 'user_limit',
  position: 'position',
};

const ROLE_KEYS: Record<string, string> = {
  name: 'name',
  color: 'color',
  hoist: 'hoist',
  mentionable: 'mentionable',
};

function fieldChanges(
  fields: Diff | undefined,
  keys: Record<string, string>,
  extra: (key: string, value: unknown) => ApiAuditLogChange | null = () => null,
): ApiAuditLogChange[] {
  const after = asRecord(fields?.after);
  if (after === null) return [];
  return Object.entries(after).flatMap(([key, value]) => {
    const special = extra(key, value);
    if (special !== null) return [special];
    if (key === 'parentId') return [change('parent_id', null, idOrNull(value))];
    const apiKey = keys[key];
    return apiKey === undefined || value === undefined ? [] : [change(apiKey, null, value)];
  });
}

function bits(value: unknown, kind: 'permissions' | 'overwrite'): string | null {
  return typeof value === 'string' && /^\d+$/.test(value)
    ? permissionString(toDiscordBits(BigInt(value), null, kind))
    : null;
}

/** An overwrite's target as Discord's options: its id and type ("0" a role, "1" a member). */
function overwriteOptions(context: AuditContext, targetId: unknown): Record<string, string> | null {
  if (typeof targetId !== 'string') return null;
  const role = context.roles.has(targetId) || targetId === context.everyoneRoleId;
  return role
    ? {
        id: roleIdToApi(context, targetId),
        type: '0',
        role_name:
          targetId === context.everyoneRoleId ? '@everyone' : (context.roles.get(targetId) ?? ''),
      }
    : { id: compatId(targetId), type: '1' };
}

const LEVELS: ReadonlySet<string> = new Set(VERIFICATION_LEVELS);

/**
 * One row as a bot reads it, or `null` when Discord has no pair for it (or the row doesn't keep
 * enough: an overwrite removed before 0.0.26, which didn't write whose).
 */
export function toApiAuditLogEntry(
  context: AuditContext,
  row: AuditRowSource,
): ApiAuditLogEntry | null {
  const event = (AUDIT_ACTION_EVENTS as Record<string, number | undefined>)[row.action];
  if (event === undefined) return null;
  const changes = row.changes ?? {};
  const reasonText = changes['reason']?.after;
  const entry: ApiAuditLogEntry = {
    id: compatId(row.id),
    user_id: row.actorId === null ? null : compatId(row.actorId),
    target_id: row.targetId === null ? null : compatId(row.targetId),
    action_type: event,
    ...(typeof reasonText === 'string' && reasonText !== '' ? { reason: reasonText } : {}),
  };
  const out: ApiAuditLogChange[] = [];

  switch (row.action) {
    case 'guild_update': {
      out.push(...fieldChanges(changes['fields'], { name: 'name' }));
      if (changes['icon'] !== undefined) {
        out.push(change('icon_hash', null, imageHash(changes['icon'].after as string | null)));
      }
      if (changes['banner'] !== undefined) {
        out.push(change('banner_hash', null, imageHash(changes['banner'].after as string | null)));
      }
      break;
    }
    case 'guild_safety_update': {
      const level = changes['verificationLevel'];
      if (level !== undefined) {
        const of = (value: unknown) =>
          typeof value === 'string' && LEVELS.has(value)
            ? toApiVerificationLevel(value as VerificationLevel)
            : null;
        out.push(change('verification_level', of(level.before), of(level.after)));
      }
      break;
    }
    case 'guild_owner_transfer': {
      const owner = changes['ownerId'];
      if (owner !== undefined) {
        out.push(change('owner_id', idOrNull(owner.before), idOrNull(owner.after)));
      }
      break;
    }
    case 'channel_update':
      out.push(...fieldChanges(changes['fields'], CHANNEL_KEYS));
      break;
    case 'role_update':
      out.push(
        ...fieldChanges(changes['fields'], ROLE_KEYS, (key, value) =>
          key === 'permissions' ? change('permissions', null, bits(value, 'permissions')) : null,
        ),
      );
      // `@everyone`'s goes out with the guild's id, as everywhere.
      if (row.targetId === context.everyoneRoleId) entry.target_id = compatId(context.guildId);
      break;
    case 'role_create':
    case 'role_delete':
      if (row.targetId === context.everyoneRoleId) entry.target_id = compatId(context.guildId);
      break;
    case 'overwrite_update': {
      const overwrite = changes['overwrite'];
      const after = asRecord(overwrite?.after);
      const before = asRecord(overwrite?.before);
      const options = overwriteOptions(context, after?.['targetId'] ?? before?.['targetId']);
      if (options === null) return null;
      entry.options = options;
      if (after === null) {
        entry.action_type = ApiAuditLogEvent.CHANNEL_OVERWRITE_DELETE;
      } else {
        out.push(change('allow', null, bits(after['allow'], 'overwrite')));
        out.push(change('deny', null, bits(after['deny'], 'overwrite')));
      }
      break;
    }
    case 'member_update': {
      const nick = changes['nick'];
      if (nick !== undefined) out.push(change('nick', nick.before, nick.after));
      break;
    }
    case 'member_timeout': {
      const until = changes['until'];
      if (until !== undefined) {
        out.push(change('communication_disabled_until', until.before, until.after));
      }
      break;
    }
    case 'member_voice_update':
      for (const key of ['mute', 'deaf'] as const) {
        const diff = changes[key];
        if (diff !== undefined) out.push(change(key, diff.before, diff.after));
      }
      break;
    case 'member_role_update': {
      const role = changes['role'];
      const added = typeof role?.after === 'string' ? role.after : null;
      const removed = typeof role?.before === 'string' ? role.before : null;
      const named = (id: string) => [
        { id: roleIdToApi(context, id), name: context.roles.get(id) ?? '' },
      ];
      if (added !== null) out.push({ key: '$add', new_value: named(added) });
      if (removed !== null) out.push({ key: '$remove', new_value: named(removed) });
      break;
    }
    case 'member_move': {
      const channel = idOrNull(changes['channel']?.after);
      entry.options = { count: '1', ...(channel === null ? {} : { channel_id: channel }) };
      break;
    }
    case 'member_disconnect':
      entry.options = { count: '1' };
      break;
    case 'invite_create':
    case 'invite_delete': {
      // Discord's entry names the invite by its code; a row from before 0.0.26 doesn't keep it.
      const diff = changes['invite'];
      const invite = asRecord(row.action === 'invite_create' ? diff?.after : diff?.before);
      if (invite === null || typeof invite['code'] !== 'string') return null;
      const created = row.action === 'invite_create';
      const field = (key: string, value: unknown) =>
        created ? change(key, null, value) : change(key, value, null);
      out.push(
        field('code', invite['code']),
        field('channel_id', idOrNull(invite['channelId'])),
        field('max_uses', invite['maxUses']),
        field('max_age', invite['maxAgeSeconds']),
        field('temporary', false),
      );
      break;
    }
    case 'emoji_update': {
      const name = changes['name'];
      if (name !== undefined) out.push(change('name', name.before, name.after));
      break;
    }
    case 'thread_update':
      for (const key of ['name', 'locked'] as const) {
        const diff = changes[key];
        if (diff !== undefined) out.push(change(key, diff.before, diff.after));
      }
      break;
    default:
      break;
  }
  const kept = out.filter((item) => 'old_value' in item || 'new_value' in item);
  if (kept.length > 0) entry.changes = kept;
  return entry;
}

/** The answer of `GET /guilds/{id}/audit-logs`: the entries, the users they name, and the lists Klang doesn't fill. */
export function toApiAuditLog<User>(entries: readonly ApiAuditLogEntry[], users: readonly User[]) {
  return {
    audit_log_entries: [...entries],
    users: [...users],
    application_commands: [],
    auto_moderation_rules: [],
    guild_scheduled_events: [],
    integrations: [],
    threads: [],
    webhooks: [],
  };
}
