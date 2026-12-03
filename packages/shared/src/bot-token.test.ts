import { describe, expect, it } from 'vitest';

import {
  BOT_TOKEN_PATTERN,
  botIdentifyDayKey,
  botTokenCacheKey,
  botTokenEpochKey,
  generateBotToken,
  hashBotToken,
  parseBotToken,
  sameBotTokenHash,
  utcDayEnd,
} from './bot-token.js';
import { COMPAT_ID_OFFSET, fromAnyId } from './snowflake.js';

const BOT = 123_456_789_012_345n + COMPAT_ID_OFFSET;

describe('a bot token', () => {
  it('has the documented shape (GitHub’s expression) and carries the compatible id', () => {
    const token = generateBotToken(BOT, Date.UTC(2026, 10, 14));
    expect(token).toMatch(BOT_TOKEN_PATTERN);
    expect(/[A-Za-z0-9_-]{24,28}\.[A-Za-z0-9_-]{6}\.klang_[A-Za-z0-9]{38}/.test(token)).toBe(true);
    const [first] = token.split('.');
    expect(Buffer.from(first ?? '', 'base64url').toString()).toBe(BOT.toString());
    const parsed = parseBotToken(token);
    expect(parsed?.id).toBe(BOT);
    expect(fromAnyId(parsed?.id ?? 0n)).toBe(123_456_789_012_345n);
    expect(parsed?.createdAt).toBe(Date.UTC(2026, 10, 14));
  });

  it('is different every time', () => {
    const tokens = new Set(Array.from({ length: 50 }, () => generateBotToken(BOT)));
    expect(tokens.size).toBe(50);
  });

  it('rejects a good shape with a wrong CRC, and anything else, without looking it up', () => {
    const token = generateBotToken(BOT);
    const last = token.at(-1) === 'A' ? 'B' : 'A';
    expect(parseBotToken(`${token.slice(0, -1)}${last}`)).toBeNull();
    // A changed random character breaks the CRC too.
    const index = token.indexOf('klang_') + 10;
    const swapped = token[index] === 'x' ? 'y' : 'x';
    expect(parseBotToken(`${token.slice(0, index)}${swapped}${token.slice(index + 1)}`)).toBeNull();
    expect(parseBotToken('')).toBeNull();
    expect(parseBotToken(`${token} `)).toBeNull();
    expect(parseBotToken('MTIz.abc.def')).toBeNull();
    // A Discord-shaped token (no marker) isn't ours.
    expect(parseBotToken('MTIzNDU2Nzg5MDEyMzQ1Njc4OQ.GZ0tC8.' + 'a'.repeat(38))).toBeNull();
  });

  it('is stored only as its SHA-256', () => {
    const token = generateBotToken(BOT);
    const hash = hashBotToken(token);
    expect(hash).toHaveLength(32);
    expect(sameBotTokenHash(hash, hashBotToken(token))).toBe(true);
    expect(sameBotTokenHash(hash, hashBotToken(generateBotToken(BOT)))).toBe(false);
    expect(botTokenCacheKey(hash)).toBe(`bot-token:${hash.toString('hex')}`);
    // The revocation epoch never collides with a hash's key (64 hex characters).
    expect(botTokenEpochKey(42n)).toBe('bot-token:epoch:42');
  });
});

describe('the daily IDENTIFY count', () => {
  it('has one key per application and UTC day, and the day ends at UTC midnight', () => {
    const late = Date.parse('2026-11-15T23:59:59.000Z');
    expect(botIdentifyDayKey(42n, late)).toBe('bot-identify:42:2026-11-15');
    expect(botIdentifyDayKey('42', late + 1000)).toBe('bot-identify:42:2026-11-16');
    expect(utcDayEnd(late)).toBe(Date.parse('2026-11-16T00:00:00.000Z'));
    expect(utcDayEnd(Date.parse('2026-12-31T00:00:00.000Z'))).toBe(
      Date.parse('2027-01-01T00:00:00.000Z'),
    );
  });
});
