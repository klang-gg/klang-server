import { describe, expect, it } from 'vitest';

import {
  customStatusInputSchema,
  isValidTimeZone,
  liveCustomStatus,
  nextMidnightIn,
  resolveCustomStatusExpiry,
  storedCustomStatus,
  storedCustomStatusEmoji,
  updateMyUserSchema,
} from './custom-status.js';
import { getEntitlements } from './entitlements.js';
import { storedProfileColors, storedProfileLinks } from './user.js';

const at = (iso: string): Date => new Date(iso);

describe('nextMidnightIn', () => {
  it('is the start of tomorrow in that zone', () => {
    // 20:00 in Madrid (UTC+1 in November) → 00:00 of the 28th there = 23:00Z of the 27th.
    expect(nextMidnightIn('Europe/Madrid', at('2026-11-27T19:00:00Z')).toISOString()).toBe(
      '2026-11-27T23:00:00.000Z',
    );
    // Already past midnight UTC but still the 27th in New York (UTC-5).
    expect(nextMidnightIn('America/New_York', at('2026-11-28T02:00:00Z')).toISOString()).toBe(
      '2026-11-28T05:00:00.000Z',
    );
    expect(nextMidnightIn('UTC', at('2026-11-27T23:59:59Z')).toISOString()).toBe(
      '2026-11-28T00:00:00.000Z',
    );
  });

  it('with half and quarter hour offsets', () => {
    expect(nextMidnightIn('Asia/Kolkata', at('2026-11-27T10:00:00Z')).toISOString()).toBe(
      '2026-11-27T18:30:00.000Z',
    );
    expect(nextMidnightIn('Asia/Kathmandu', at('2026-11-27T10:00:00Z')).toISOString()).toBe(
      '2026-11-27T18:15:00.000Z',
    );
  });

  it('on a day the clocks change', () => {
    // Madrid moves forward on 29 March 2026 at 02:00: the next midnight from the 28th is still
    // at UTC+1, and the one from the 29th at UTC+2.
    expect(nextMidnightIn('Europe/Madrid', at('2026-03-28T12:00:00Z')).toISOString()).toBe(
      '2026-03-28T23:00:00.000Z',
    );
    expect(nextMidnightIn('Europe/Madrid', at('2026-03-29T12:00:00Z')).toISOString()).toBe(
      '2026-03-29T22:00:00.000Z',
    );
    // Santiago skips its midnight on 6 September 2026 (00:00 → 01:00): the day starts at 01:00.
    expect(nextMidnightIn('America/Santiago', at('2026-09-05T20:00:00Z')).toISOString()).toBe(
      '2026-09-06T04:00:00.000Z',
    );
  });
});

describe('resolveCustomStatusExpiry', () => {
  const now = at('2026-11-27T19:00:00Z');

  it('adds the fixed ones and never is null', () => {
    expect(resolveCustomStatusExpiry('30m', now)?.toISOString()).toBe('2026-11-27T19:30:00.000Z');
    expect(resolveCustomStatusExpiry('1h', now)?.toISOString()).toBe('2026-11-27T20:00:00.000Z');
    expect(resolveCustomStatusExpiry('4h', now)?.toISOString()).toBe('2026-11-27T23:00:00.000Z');
    expect(resolveCustomStatusExpiry('never', now)).toBeNull();
  });

  it('"today" is midnight in the person’s zone, or UTC’s without a valid one', () => {
    expect(resolveCustomStatusExpiry('today', now, 'Asia/Tokyo')?.toISOString()).toBe(
      '2026-11-28T15:00:00.000Z',
    );
    expect(resolveCustomStatusExpiry('today', now)?.toISOString()).toBe('2026-11-28T00:00:00.000Z');
    expect(resolveCustomStatusExpiry('today', now, 'Mars/Olympus')?.toISOString()).toBe(
      '2026-11-28T00:00:00.000Z',
    );
  });
});

describe('isValidTimeZone', () => {
  it('knows the IANA zones and nothing else', () => {
    expect(isValidTimeZone('Europe/Madrid')).toBe(true);
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
    expect(isValidTimeZone('')).toBe(false);
  });
});

describe('liveCustomStatus', () => {
  const status = { text: 'On holiday', emoji: null, expiresAt: '2026-11-28T00:00:00.000Z' };

  it('hides it at its time even if nothing arrives', () => {
    expect(liveCustomStatus(status, Date.parse('2026-11-27T23:59:59Z'))).toBe(status);
    expect(liveCustomStatus(status, Date.parse('2026-11-28T00:00:00Z'))).toBeNull();
    expect(liveCustomStatus({ ...status, expiresAt: null }, Date.now())).not.toBeNull();
    expect(liveCustomStatus(null, Date.now())).toBeNull();
    expect(liveCustomStatus(undefined, Date.now())).toBeNull();
  });
});

describe('customStatusInputSchema', () => {
  it('takes a text, an emoji or both, up to 128 and one line', () => {
    const parsed = customStatusInputSchema.parse({
      text: '  On holiday  ',
      emoji: { name: '🏖️' },
      expiresIn: 'today',
      timeZone: 'Europe/Madrid',
    });
    expect(parsed.text).toBe('On holiday');
    expect(
      customStatusInputSchema.safeParse({ emoji: { name: '🏖️' }, expiresIn: 'never' }).success,
    ).toBe(true);
    expect(customStatusInputSchema.safeParse({ text: '', expiresIn: 'never' }).success).toBe(false);
    expect(customStatusInputSchema.safeParse({ expiresIn: 'never' }).success).toBe(false);
    expect(
      customStatusInputSchema.safeParse({ text: 'a'.repeat(128), expiresIn: '1h' }).success,
    ).toBe(true);
    expect(
      customStatusInputSchema.safeParse({ text: 'a'.repeat(129), expiresIn: '1h' }).success,
    ).toBe(false);
    expect(customStatusInputSchema.safeParse({ text: 'a\nb', expiresIn: '1h' }).success).toBe(
      false,
    );
    expect(customStatusInputSchema.safeParse({ text: 'Hi', expiresIn: '2h' }).success).toBe(false);
    expect(
      customStatusInputSchema.safeParse({ text: 'Hi', expiresIn: 'today', timeZone: 'Nowhere' })
        .success,
    ).toBe(false);
  });

  it('a Unicode emoji is one emoji; a server one has its id and name', () => {
    const unicode = (name: string) =>
      customStatusInputSchema.safeParse({ emoji: { name }, expiresIn: 'never' }).success;
    expect(unicode('🏖️')).toBe(true);
    expect(unicode('👍🏽')).toBe(true);
    expect(unicode('a')).toBe(false);
    expect(unicode('🏖️🏖️')).toBe(false);
    const server = customStatusInputSchema.parse({
      emoji: { id: '123', name: 'party_parrot', animated: true },
      expiresIn: 'never',
    });
    expect(server.emoji && storedCustomStatusEmoji(server.emoji)).toEqual({
      id: '123',
      name: 'party_parrot',
      animated: true,
    });
    expect(
      customStatusInputSchema.safeParse({
        emoji: { id: '123', name: 'no spaces' },
        expiresIn: 'never',
      }).success,
    ).toBe(false);
    expect(storedCustomStatusEmoji({ name: '🏖️' })).toEqual({ name: '🏖️' });
  });
});

describe('storedCustomStatus', () => {
  const now = Date.parse('2026-11-27T12:00:00Z');
  const row = (text: string | null, expiresAt: Date | null) => ({
    customStatusText: text,
    customStatusEmoji: text === null ? { name: '🎧' } : null,
    customStatusExpiresAt: expiresAt,
  });

  it('travels as text, emoji and expiry, while it lasts', () => {
    expect(storedCustomStatus(row('Out', new Date(now + 1000)), now)).toEqual({
      text: 'Out',
      emoji: null,
      expiresAt: '2026-11-27T12:00:01.000Z',
    });
    expect(storedCustomStatus(row(null, null), now)).toEqual({
      text: null,
      emoji: { name: '🎧' },
      expiresAt: null,
    });
  });

  it('none if there is nothing, or once it has expired', () => {
    expect(
      storedCustomStatus(
        { customStatusText: null, customStatusEmoji: null, customStatusExpiresAt: null },
        now,
      ),
    ).toBeNull();
    expect(storedCustomStatus(row('Out', new Date(now)), now)).toBeNull();
  });
});

describe('updateMyUserSchema (PATCH /users/@me)', () => {
  it('takes the profile and the status together, and null removes them', () => {
    const parsed = updateMyUserSchema.parse({
      pronouns: ' they/them ',
      profileColors: [0x112233, 0xffffff],
      profileLinks: [{ url: 'https://example.com', label: '' }],
      customStatus: { text: 'Hi', expiresIn: '4h' },
    });
    expect(parsed).toMatchObject({
      pronouns: 'they/them',
      profileColors: [0x112233, 0xffffff],
      profileLinks: [{ url: 'https://example.com', label: null }],
      customStatus: { text: 'Hi', expiresIn: '4h' },
    });
    expect(
      updateMyUserSchema.parse({ pronouns: '', profileColors: null, customStatus: null }),
    ).toEqual({ pronouns: null, profileColors: null, customStatus: null });
  });

  it('refuses links that aren’t https, a fourth one and colours out of range', () => {
    for (const body of [
      { profileLinks: [{ url: 'http://example.com' }] },
      { profileLinks: [{ url: 'data:text/html,hi' }] },
      { profileLinks: [{ url: 'https://a:b@example.com' }] },
      { profileLinks: Array.from({ length: 4 }, () => ({ url: 'https://example.com' })) },
      { profileColors: [0, 0x1000000] },
      { profileColors: [0] },
      { pronouns: 'a\nb' },
    ]) {
      expect(updateMyUserSchema.safeParse(body).success, JSON.stringify(body)).toBe(false);
    }
  });
});

describe('the profile as stored', () => {
  it('two colours or none; links always a list', () => {
    expect(storedProfileColors([1, 2])).toEqual([1, 2]);
    expect(storedProfileColors([1])).toBeNull();
    expect(storedProfileColors(null)).toBeNull();
    expect(storedProfileLinks(null)).toEqual([]);
    expect(
      storedProfileLinks([
        { url: 'https://a.example', label: null },
        { url: 'https://b.example', label: 'B' },
      ]),
    ).toEqual([
      { url: 'https://a.example', label: null },
      { url: 'https://b.example', label: 'B' },
    ]);
  });

  it('the two colours are for Plus and Pro (P4, docs/15)', () => {
    expect(getEntitlements(null, 'free').profileColors).toBe(false);
    expect(getEntitlements(null, 'plus').profileColors).toBe(true);
    expect(getEntitlements(null, 'pro').profileColors).toBe(true);
    // A server's tier doesn't give it to you: it's yours.
    expect(getEntitlements({ tier: 2 }, 'free').profileColors).toBe(false);
  });
});
