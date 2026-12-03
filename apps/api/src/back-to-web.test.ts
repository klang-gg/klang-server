import { describe, expect, it } from 'vitest';

import { withWebCallback } from './back-to-web.js';

const WEB = 'https://app.klang.gg';
const link = (callback?: string): string => {
  const url = new URL('https://api.klang.gg/api/auth/verify-email?token=abc');
  if (callback !== undefined) url.searchParams.set('callbackURL', callback);
  return url.toString();
};
const callbackOf = (url: string): string | null => new URL(url).searchParams.get('callbackURL');

describe('withWebCallback', () => {
  it('"/" leads to the web messages, not to the API root', () => {
    expect(callbackOf(withWebCallback(link('/'), WEB))).toBe('https://app.klang.gg/messages');
  });

  it('without a callback, also to the messages', () => {
    expect(callbackOf(withWebCallback(link(), WEB))).toBe('https://app.klang.gg/messages');
  });

  it('a relative path is kept, on the web', () => {
    expect(callbackOf(withWebCallback(link('/settings/account'), WEB))).toBe(
      'https://app.klang.gg/settings/account',
    );
  });

  it('an absolute callback is left as is, and so is the token', () => {
    const url = withWebCallback(link('https://app.klang.gg/invite/abc'), WEB);
    expect(callbackOf(url)).toBe('https://app.klang.gg/invite/abc');
    expect(new URL(url).searchParams.get('token')).toBe('abc');
  });

  it('"//other.site" is not taken as relative (Better Auth rejects it as untrusted)', () => {
    expect(callbackOf(withWebCallback(link('//evil.example'), WEB))).toBe('//evil.example');
  });
});
