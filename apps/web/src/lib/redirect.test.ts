import { describe, expect, it } from 'vitest';

import { safeRedirect, isPublicRoute } from './redirect.js';

describe('isPublicRoute', () => {
  it('the home page, sign-in, the legal texts, an invite and Discovery are seen without a session', () => {
    for (const route of [
      '/',
      '/discover',
      '/auth/login',
      '/auth/register',
      '/auth/reset-password',
      '/legal/privacy',
      '/legal/terms',
      '/legal/developers',
      '/invite/abcd2345',
    ]) {
      expect(isPublicRoute(route)).toBe(true);
    }
  });

  it('the rest asks you to sign in', () => {
    for (const route of [
      '/messages',
      '/messages/123',
      '/servers/1/2',
      '/settings/security',
      '/subscription',
      '/invite',
      '/discover/123',
      '/discoverx',
      '/authx',
      '/no-existe',
    ]) {
      expect(isPublicRoute(route)).toBe(false);
    }
  });
});

describe('safeRedirect', () => {
  it('keeps the app routes, with their query and their hash', () => {
    expect(safeRedirect('/messages/123')).toBe('/messages/123');
    expect(safeRedirect('/subscription?checkout_id=abc#x')).toBe('/subscription?checkout_id=abc#x');
  });

  it('ignores what would lead outside', () => {
    for (const value of [
      '//evil.com',
      '//evil.com/messages',
      '/\\evil.com',
      'https://evil.com',
      'javascript:alert(1)',
      'evil.com',
      '/\t/evil.com',
      '/\n/evil.com',
      '',
      null,
      42,
      `/${'a'.repeat(3000)}`,
    ]) {
      expect(safeRedirect(value)).toBeNull();
    }
  });

  it('does not go back to the sign-in itself', () => {
    expect(safeRedirect('/auth/login')).toBeNull();
    expect(safeRedirect('/auth/register?redirect=/messages')).toBeNull();
  });
});
