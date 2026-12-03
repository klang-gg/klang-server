import { fromTimestamp, timestampOf, toCompatId } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import {
  AUDIT_LOG_REASON_MAX_LENGTH,
  BULK_DELETE_MAX_AGE_MS,
  apiIdTimestamp,
  auditLogReasonOf,
  banBodySchema,
  bulkDeleteBodySchema,
  listBansQuerySchema,
  modifyMemberBodySchema,
  toApiBan,
  toApiGuildBanEvent,
  tooOldToBulkDelete,
} from './moderation.js';
import { parseApiInput } from './schemas.js';

const DAY = 86_400_000;
const user = {
  id: '123456789012345',
  username: 'luis',
  displayName: 'Luis',
  avatarUrl: null,
  bannerUrl: null,
  accentColor: null,
  flags: '0',
};

describe('the audit log reason', () => {
  it('is URL-decoded, trimmed and cut at 512 code points; empty or missing is null', () => {
    expect(auditLogReasonOf(encodeURIComponent('  Spam · ñ 🎉 '))).toBe('Spam · ñ 🎉');
    expect(auditLogReasonOf('plain text')).toBe('plain text');
    // A bare % isn't URI-encoded: it goes as it came.
    expect(auditLogReasonOf('100% spam')).toBe('100% spam');
    expect(auditLogReasonOf(encodeURIComponent('line\nbreak'))).toBe('line break');
    expect(auditLogReasonOf('   ')).toBeNull();
    expect(auditLogReasonOf(undefined)).toBeNull();
    expect(auditLogReasonOf(['first', 'second'])).toBe('first');
    const long = auditLogReasonOf(encodeURIComponent('🎉'.repeat(600)));
    expect(Array.from(long ?? '')).toHaveLength(AUDIT_LOG_REASON_MAX_LENGTH);
    expect(long?.endsWith('🎉')).toBe(true);
  });
});

describe('the 14 days of a bulk delete, on the compatible ids', () => {
  it('a compatible id’s instant, as a library computes it, is Klang’s instant of the internal id', () => {
    for (const at of [Date.UTC(2025, 0, 1), Date.UTC(2026, 10, 15, 12, 30), Date.now()]) {
      const id = fromTimestamp(at);
      expect(apiIdTimestamp(toCompatId(id))).toBe(timestampOf(id));
      expect(apiIdTimestamp(toCompatId(id))).toBe(at);
    }
  });

  it('too old from two weeks on, measured on the compatible id', () => {
    const now = Date.UTC(2026, 10, 15);
    const fresh = fromTimestamp(now - 13 * DAY);
    const edge = fromTimestamp(now - BULK_DELETE_MAX_AGE_MS);
    const old = fromTimestamp(now - 15 * DAY);
    expect(tooOldToBulkDelete(fresh, now)).toBe(false);
    expect(tooOldToBulkDelete(edge.toString(), now)).toBe(true);
    expect(tooOldToBulkDelete(old, now)).toBe(true);
    // An internal id read as if it were Discord's would be ten years older: that's the trap.
    expect(now - (Number(fresh >> 22n) + 1_420_070_400_000)).toBeGreaterThan(
      BULK_DELETE_MAX_AGE_MS,
    );
  });

  it('the body: 2 to 100 ids, either kind, to the internal ones', () => {
    const id = fromTimestamp(Date.UTC(2026, 10, 1));
    const ok = parseApiInput(bulkDeleteBodySchema, {
      messages: [toCompatId(id).toString(), id.toString()],
    });
    expect(ok).toEqual({ ok: true, data: { messages: [id.toString(), id.toString()] } });
    for (const messages of [
      [],
      [id.toString()],
      Array.from({ length: 101 }, () => id.toString()),
    ]) {
      const bad = parseApiInput(bulkDeleteBodySchema, { messages });
      expect(bad.ok).toBe(false);
      if (!bad.ok) expect(bad.error.body.code).toBe(50035);
    }
  });
});

describe('bans', () => {
  it('the body: deleting messages is validated and dropped; no body is fine', () => {
    expect(parseApiInput(banBodySchema, { delete_message_seconds: 3600 })).toEqual({
      ok: true,
      data: {},
    });
    expect(parseApiInput(banBodySchema, undefined)).toEqual({ ok: true, data: {} });
    expect(parseApiInput(banBodySchema, { delete_message_days: 8 }).ok).toBe(false);
    expect(parseApiInput(banBodySchema, { delete_message_seconds: 604_801 }).ok).toBe(false);
  });

  it('the list’s query: up to 1000, 1000 by default, the ids to internal', () => {
    expect(parseApiInput(listBansQuerySchema, {})).toEqual({ ok: true, data: { limit: 1000 } });
    const after = toCompatId(123n).toString();
    expect(parseApiInput(listBansQuerySchema, { after, limit: '5' })).toEqual({
      ok: true,
      data: { after: '123', limit: 5 },
    });
    expect(parseApiInput(listBansQuerySchema, { limit: '1001' }).ok).toBe(false);
  });

  it('a ban and its events, with the compatible id', () => {
    expect(toApiBan({ reason: 'Raid', user })).toMatchObject({
      reason: 'Raid',
      user: { id: toCompatId(BigInt(user.id)).toString(), username: 'luis' },
    });
    expect(toApiGuildBanEvent('42', user)).toMatchObject({
      guild_id: toCompatId(42n).toString(),
      user: { id: toCompatId(BigInt(user.id)).toString() },
    });
  });
});

describe('changing a member', () => {
  it('only what was sent; an empty nick removes it, null lifts the timeout', () => {
    expect(parseApiInput(modifyMemberBodySchema, {})).toEqual({ ok: true, data: {} });
    const role = toCompatId(77n).toString();
    expect(
      parseApiInput(modifyMemberBodySchema, {
        nick: '',
        roles: [role],
        communication_disabled_until: null,
        flags: 0,
      }),
    ).toEqual({ ok: true, data: { nick: null, roles: ['77'], communicationDisabledUntil: null } });
    const until = '2026-11-20T10:00:00.000+00:00';
    const parsed = parseApiInput(modifyMemberBodySchema, { communication_disabled_until: until });
    expect(parsed.ok && parsed.data.communicationDisabledUntil?.getTime()).toBe(Date.parse(until));
  });

  it('voice (mute, deaf, moving) isn’t done through the API yet: 50035; false is fine', () => {
    for (const body of [
      { mute: true },
      { deaf: true },
      { channel_id: null },
      { channel_id: '1' },
    ]) {
      const bad = parseApiInput(modifyMemberBodySchema, body);
      expect(bad.ok, JSON.stringify(body)).toBe(false);
    }
    expect(parseApiInput(modifyMemberBodySchema, { mute: false, deaf: false }).ok).toBe(true);
    expect(parseApiInput(modifyMemberBodySchema, { nick: 'x'.repeat(33) }).ok).toBe(false);
    expect(parseApiInput(modifyMemberBodySchema, { communication_disabled_until: 'soon' }).ok).toBe(
      false,
    );
  });
});
