import { describe, expect, it } from 'vitest';

import {
  ANONYMOUS_USERNAME_PREFIX,
  GUEST_DISPLAY_NAMES,
  USERNAME_MAX_LENGTH,
  generateAnonymousUsername,
  isValidUsername,
  normalizeUsername,
  usernameSchema,
} from './username.js';

describe('username', () => {
  it('normalises to lower case and trims the edges', () => {
    expect(normalizeUsername('  DaViD  ')).toBe('david');
  });

  it('accepts the allowed characters', () => {
    for (const value of ['ab', 'david', 'd.a_v-i.d', '0123456789', 'a'.repeat(32)]) {
      expect(isValidUsername(value), value).toBe(true);
    }
  });

  it('rejects what does not follow the rule', () => {
    for (const value of ['a', 'a'.repeat(33), 'David', 'da vid', 'davíd', 'david!', '']) {
      expect(isValidUsername(value), value).toBe(false);
    }
  });

  it('the schema normalises before validating, so it accepts upper case', () => {
    expect(usernameSchema.parse('DAVID')).toBe('david');
    expect(usernameSchema.parse('  David.1  ')).toBe('david.1');
  });

  it('the schema explains what to do when it fails, in English (the client translates it)', () => {
    const result = usernameSchema.safeParse('a');
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toContain('at least');

    const invalid = usernameSchema.safeParse('davíd');
    expect(invalid.success).toBe(false);
    expect(invalid.error?.issues[0]?.message).toContain('Use only');
  });

  it('the anonymous usernames it generates are valid, in English (`guest-`) and do not repeat', () => {
    const generated = new Set<string>();

    for (let i = 0; i < 500; i++) {
      const value = generateAnonymousUsername(crypto.getRandomValues(new Uint8Array(10)));
      expect(isValidUsername(value), value).toBe(true);
      expect(value.startsWith('guest-'), value).toBe(true);
      expect(value.length).toBeLessThanOrEqual(USERNAME_MAX_LENGTH);
      generated.add(value);
    }

    expect(generated.size).toBe(500);
  });

  it('the anonymous prefix is `guest-` and their name, each language one', () => {
    expect(ANONYMOUS_USERNAME_PREFIX).toBe('guest-');
    expect(GUEST_DISPLAY_NAMES.en).toBe('Guest');
    expect(GUEST_DISPLAY_NAMES.de).toBe('Gast');
    for (const name of Object.values(GUEST_DISPLAY_NAMES)) expect(name.trim()).not.toBe('');
  });
});
