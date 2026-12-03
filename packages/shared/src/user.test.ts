import { describe, expect, it } from 'vitest';

import { localeSchema, snowflakeSchema } from './user.js';

/**
 * These two are among the few places where a badly escaped character breaks nothing
 * visible until someone sends a real id. With a test, it breaks here.
 */
describe('snowflakeSchema', () => {
  it('accepts a real snowflake', () => {
    expect(snowflakeSchema.safeParse('224595088481714176').success).toBe(true);
    expect(snowflakeSchema.safeParse('0').success).toBe(true);
  });

  it('rejects what does not fit in a Postgres bigint', () => {
    expect(snowflakeSchema.safeParse('9223372036854775807').success).toBe(true);
    expect(snowflakeSchema.safeParse('9223372036854775808').success).toBe(false);
    expect(snowflakeSchema.safeParse('9'.repeat(21)).success).toBe(false);
  });

  it('rejects what is not a string of digits', () => {
    for (const value of ['', 'ddd', '12a', '-1', '1.5', ' 12', '12 ']) {
      expect(snowflakeSchema.safeParse(value).success, value).toBe(false);
    }
  });
});

describe('localeSchema', () => {
  it('accepts ours and "like the device" (null)', () => {
    for (const value of ['es', 'en', 'pt-BR', 'ja', 'pl', null]) {
      expect(localeSchema.safeParse(value).success, String(value)).toBe(true);
    }
  });

  it('rejects what is not one of ours', () => {
    for (const value of ['', 'e', 'español', 'es_ES', 'es-ES', 'zh-Hans', 'pt']) {
      expect(localeSchema.safeParse(value).success, value).toBe(false);
    }
  });
});
