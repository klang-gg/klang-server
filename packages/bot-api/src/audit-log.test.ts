import { DiscordPermission, Permission, toCompatId } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import {
  AUDIT_ACTION_EVENTS,
  AUDIT_UNMAPPED_ACTIONS,
  ApiAuditLogEvent,
  auditActionsFor,
  auditLogQuerySchema,
  toApiAuditLog,
  toApiAuditLogEntry,
  type AuditRowSource,
} from './audit-log.js';
import { parseApiInput } from './schemas.js';

const compat = (id: string): string => toCompatId(BigInt(id)).toString();

const context = {
  guildId: '100',
  everyoneRoleId: '101',
  roles: new Map([
    ['101', '@everyone'],
    ['102', 'Mods'],
  ]),
};

function row(action: string, changes: AuditRowSource['changes'] = null, targetId = '500') {
  return { id: '900', actorId: '700', action, targetId, changes };
}

describe('the audit log for bots', () => {
  it('every Klang action is either mapped or listed as unmapped, never both', () => {
    const mapped = new Set(Object.keys(AUDIT_ACTION_EVENTS));
    for (const action of AUDIT_UNMAPPED_ACTIONS) expect(mapped.has(action), action).toBe(false);
    for (const action of AUDIT_UNMAPPED_ACTIONS) {
      expect(toApiAuditLogEntry(context, row(action))).toBeNull();
    }
  });

  it('the ids compatible, the reason apart, and no changes when Klang keeps none', () => {
    expect(
      toApiAuditLogEntry(context, row('member_kick', { reason: { before: null, after: 'Spam' } })),
    ).toEqual({
      id: compat('900'),
      user_id: compat('700'),
      target_id: compat('500'),
      action_type: ApiAuditLogEvent.MEMBER_KICK,
      reason: 'Spam',
    });
  });

  it('a channel’s fields under Discord’s keys', () => {
    const entry = toApiAuditLogEntry(
      context,
      row('channel_update', {
        fields: {
          before: null,
          after: { name: 'news', rateLimitPerUser: 5, parentId: '300', unknown: 1 },
        },
      }),
    );
    expect(entry?.changes).toEqual([
      { key: 'name', new_value: 'news' },
      { key: 'rate_limit_per_user', new_value: 5 },
      { key: 'parent_id', new_value: compat('300') },
    ]);
  });

  it('an overwrite set (14) with Discord’s bits, removed (15), and an old removal left out', () => {
    const set = toApiAuditLogEntry(
      context,
      row('overwrite_update', {
        overwrite: {
          before: null,
          after: { targetId: '102', allow: Permission.ADD_REACTIONS.toString(), deny: '0' },
        },
      }),
    );
    expect(set).toMatchObject({
      action_type: ApiAuditLogEvent.CHANNEL_OVERWRITE_UPDATE,
      options: { id: compat('102'), type: '0', role_name: 'Mods' },
      changes: [
        { key: 'allow', new_value: DiscordPermission.ADD_REACTIONS.toString() },
        { key: 'deny', new_value: '0' },
      ],
    });
    const removed = toApiAuditLogEntry(
      context,
      row('overwrite_update', { overwrite: { before: { targetId: '101' }, after: null } }),
    );
    expect(removed).toMatchObject({
      action_type: ApiAuditLogEvent.CHANNEL_OVERWRITE_DELETE,
      options: { id: compat('100'), type: '0', role_name: '@everyone' },
    });
    expect(removed).not.toHaveProperty('changes');
    const member = toApiAuditLogEntry(
      context,
      row('overwrite_update', { overwrite: { before: { targetId: '777' }, after: null } }),
    );
    expect(member?.options).toEqual({ id: compat('777'), type: '1' });
    expect(toApiAuditLogEntry(context, row('overwrite_update'))).toBeNull();
  });

  it('a role’s permissions translated, and @everyone as the guild’s id', () => {
    const entry = toApiAuditLogEntry(
      context,
      row(
        'role_update',
        { fields: { before: null, after: { permissions: Permission.KICK_MEMBERS.toString() } } },
        '101',
      ),
    );
    expect(entry).toMatchObject({
      target_id: compat('100'),
      changes: [
        {
          key: 'permissions',
          new_value: (
            DiscordPermission.KICK_MEMBERS | DiscordPermission.USE_EXTERNAL_EMOJIS
          ).toString(),
        },
      ],
    });
  });

  it('a member: roles as $add and $remove with their names, nickname, timeout, voice', () => {
    expect(
      toApiAuditLogEntry(
        context,
        row('member_role_update', { role: { before: null, after: '102' } }),
      )?.changes,
    ).toEqual([{ key: '$add', new_value: [{ id: compat('102'), name: 'Mods' }] }]);
    expect(
      toApiAuditLogEntry(
        context,
        row('member_role_update', { role: { before: '999', after: null } }),
      )?.changes,
    ).toEqual([{ key: '$remove', new_value: [{ id: compat('999'), name: '' }] }]);
    expect(
      toApiAuditLogEntry(context, row('member_update', { nick: { before: 'a', after: null } })),
    ).toMatchObject({ action_type: 24, changes: [{ key: 'nick', old_value: 'a' }] });
    expect(
      toApiAuditLogEntry(
        context,
        row('member_timeout', { until: { before: null, after: '2026-12-01T00:00:00.000Z' } }),
      ),
    ).toMatchObject({
      action_type: 24,
      changes: [{ key: 'communication_disabled_until', new_value: '2026-12-01T00:00:00.000Z' }],
    });
    expect(
      toApiAuditLogEntry(context, row('member_move', { channel: { before: '1', after: '2' } })),
    ).toMatchObject({ action_type: 26, options: { count: '1', channel_id: compat('2') } });
  });

  it('the owner handed over and the verification level, as a guild update', () => {
    expect(
      toApiAuditLogEntry(
        context,
        row('guild_owner_transfer', { ownerId: { before: '1', after: '2' } }),
      ),
    ).toMatchObject({
      action_type: 1,
      changes: [{ key: 'owner_id', old_value: compat('1'), new_value: compat('2') }],
    });
    expect(
      toApiAuditLogEntry(
        context,
        row('guild_safety_update', { verificationLevel: { before: 'none', after: 'email' } }),
      )?.changes,
    ).toEqual([{ key: 'verification_level', old_value: 0, new_value: 1 }]);
  });

  it('invites by their code; a row from before 0.0.26, without it, left out', () => {
    const invite = { code: 'abc23def', channelId: '300', maxUses: 5, maxAgeSeconds: 3600 };
    expect(
      toApiAuditLogEntry(
        context,
        row('invite_create', { invite: { before: null, after: invite } }),
      ),
    ).toMatchObject({
      action_type: 40,
      changes: [
        { key: 'code', new_value: 'abc23def' },
        { key: 'channel_id', new_value: compat('300') },
        { key: 'max_uses', new_value: 5 },
        { key: 'max_age', new_value: 3600 },
        { key: 'temporary', new_value: false },
      ],
    });
    expect(
      toApiAuditLogEntry(context, row('invite_delete', { invite: { before: invite, after: null } }))
        ?.changes?.[0],
    ).toEqual({ key: 'code', old_value: 'abc23def' });
    expect(toApiAuditLogEntry(context, row('invite_create'))).toBeNull();
  });

  it('which Klang actions an action_type reads, and the query', () => {
    expect(auditActionsFor(24).sort()).toEqual(
      ['member_timeout', 'member_update', 'member_voice_update'].sort(),
    );
    expect(auditActionsFor(15)).toEqual(['overwrite_update']);
    expect(auditActionsFor(83)).toEqual([]);
    expect(parseApiInput(auditLogQuerySchema, { limit: '20', action_type: '25' })).toEqual({
      ok: true,
      data: { limit: 20, action_type: 25 },
    });
    expect(parseApiInput(auditLogQuerySchema, { limit: '101' }).ok).toBe(false);
  });

  it('the answer carries the lists Klang doesn’t fill, empty', () => {
    expect(toApiAuditLog([], [])).toEqual({
      audit_log_entries: [],
      users: [],
      application_commands: [],
      auto_moderation_rules: [],
      guild_scheduled_events: [],
      integrations: [],
      threads: [],
      webhooks: [],
    });
  });
});
