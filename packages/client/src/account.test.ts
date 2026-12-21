import {
  ErrorCode,
  FRIEND_REQUESTS_FROM,
  USERNAME_MAX_LENGTH,
  type OpenSession,
  type UserSettingsPayload,
} from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { deletionFailure, deletionInput, deletionReady } from './account-deletion.js';
import {
  DIRECT_MESSAGE_CHOICES,
  FRIEND_REQUEST_CHOICES,
  PRESENCE_AUDIENCE_CHOICES,
  withSettingsChange,
} from './account-settings.js';
import { ApiRequestError } from './api.js';
import {
  credentialErrors,
  isTwoFactorCode,
  passwordProblem,
  usernameProblem,
  type CredentialText,
} from './credentials.js';
import { activeToday, sessionName } from './open-sessions.js';
import { colorHex, linksToSave, profileForm, pronounsLine } from './profile-edit.js';
import { imageFormatOf, maxImageBytes, uploadImage } from './profile-images.js';
import { useTestPlatform } from './testing.js';

const text = (key: CredentialText): string => `[${key}]`;
const apiError = (code: ErrorCode, status = 400, details?: unknown): ApiRequestError =>
  new ApiRequestError({ code, message: `error ${String(code)}`, details }, status);

describe('the sign-in details', () => {
  it('spreads the API’s refusals by field, in the reader’s words', () => {
    expect(credentialErrors(apiError(ErrorCode.INVALID_CREDENTIALS, 401), text)).toEqual({
      fields: { password: '[wrongPassword]' },
      general: null,
    });
    expect(credentialErrors(apiError(ErrorCode.INVALID_TWO_FACTOR_CODE), text).fields).toEqual({
      code: `error ${String(ErrorCode.INVALID_TWO_FACTOR_CODE)}`,
    });
    expect(credentialErrors(apiError(ErrorCode.USERNAME_TAKEN, 409), text).fields).toHaveProperty(
      'username',
    );
    expect(
      credentialErrors(
        apiError(ErrorCode.INVALID_BODY, 400, { newPassword: 'same', email: 'same' }),
        text,
      ).fields,
    ).toEqual({ newPassword: '[samePassword]', email: '[alreadyYourEmail]' });
    expect(
      credentialErrors(
        apiError(ErrorCode.INVALID_BODY, 400, [{ path: 'email', message: 'x' }]),
        text,
      ).fields,
    ).toEqual({ email: `error ${String(ErrorCode.INVALID_BODY)}` });
  });

  it('says too many attempts on a 429, and its own sentence without an API answer', () => {
    expect(credentialErrors(apiError(ErrorCode.INVALID_CREDENTIALS, 429), text).general).toBe(
      '[tooManyAttempts]',
    );
    expect(credentialErrors(new Error('boom'), text).general).toBe('[couldNotSave]');
  });

  it('checks a username with the shared rules, in the order the schema does', () => {
    expect(usernameProblem('')).toBeNull();
    expect(usernameProblem('ada')).toBeNull();
    expect(usernameProblem('a')).toBe('tooShort');
    expect(usernameProblem('a'.repeat(USERNAME_MAX_LENGTH + 1))).toBe('tooLong');
    expect(usernameProblem('ada lovelace')).toBe('characters');
  });

  it('checks a new password’s length, and a code’s six digits', () => {
    expect(passwordProblem('')).toBeNull();
    expect(passwordProblem('short')).toBe('short');
    expect(passwordProblem('long enough password')).toBeNull();
    expect(passwordProblem('x'.repeat(1000))).toBe('long');
    expect(isTwoFactorCode(' 123456 ')).toBe(true);
    expect(isTwoFactorCode('12345')).toBe(false);
  });
});

describe('deleting the account', () => {
  const form = {
    isAnonymous: false,
    username: 'ada',
    typedUsername: '',
    password: '',
    code: '',
    needsCode: false,
  };

  it('is ready with the password, and the code once it’s asked for', () => {
    expect(deletionReady(form)).toBe(false);
    expect(deletionReady({ ...form, password: 'secret' })).toBe(true);
    expect(deletionReady({ ...form, password: 'secret', needsCode: true })).toBe(false);
    expect(
      deletionInput({ ...form, password: 'secret', needsCode: true, code: ' 123456 ' }),
    ).toEqual({ password: 'secret', code: '123456' });
  });

  it('asks an anonymous account for its username instead', () => {
    const guest = { ...form, isAnonymous: true, typedUsername: ' ADA ' };
    expect(deletionReady(guest)).toBe(true);
    expect(deletionInput(guest)).toEqual({ username: 'ADA' });
  });

  it('tells apart the servers in the way, a wrong password, a wrong code and the rest', () => {
    const servers = [
      { id: '1', name: 'One', memberCount: 3 },
      { id: '2', name: 'Two', memberCount: 4 },
    ];
    expect(
      deletionFailure(apiError(ErrorCode.ACCOUNT_OWNS_SERVERS, 409, { servers }), ['1'])
        .blockingServers,
    ).toEqual([servers[1]]);
    const wrong = deletionFailure(apiError(ErrorCode.INVALID_CREDENTIALS, 401));
    expect(wrong).toMatchObject({ wrongPassword: true, general: null, needsCode: false });
    const code = deletionFailure(apiError(ErrorCode.INVALID_TWO_FACTOR_CODE));
    expect(code).toMatchObject({ needsCode: true, general: null });
    expect(code.codeError).not.toBeNull();
    expect(deletionFailure(apiError(ErrorCode.RATE_LIMITED, 429)).general).toEqual({
      kind: 'tooManyAttempts',
    });
    expect(deletionFailure(new Error('boom')).general).toEqual({ kind: 'failed' });
  });
});

describe('the open sessions', () => {
  const session = (change: Partial<OpenSession>): OpenSession => ({
    id: '1',
    current: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    lastActiveAt: '2026-12-06T00:00:00.000Z',
    ipAddress: null,
    device: 'computer',
    browser: null,
    os: null,
    ...change,
  });

  it('names each with whatever is known', () => {
    expect(sessionName(session({ device: 'desktop-app', os: 'macOS' }))).toEqual({
      key: 'appOn',
      os: 'macOS',
    });
    expect(sessionName(session({ device: 'desktop-app' }))).toEqual({ key: 'app' });
    expect(sessionName(session({ browser: 'Chrome', os: 'Windows' }))).toEqual({
      key: 'browserOn',
      browser: 'Chrome',
      os: 'Windows',
    });
    expect(sessionName(session({ browser: 'Firefox' }))).toEqual({
      key: 'browser',
      browser: 'Firefox',
    });
    expect(sessionName(session({ os: 'Android' }))).toEqual({
      key: 'unknownBrowserOn',
      os: 'Android',
    });
    expect(sessionName(session({ device: 'unknown' }))).toEqual({ key: 'unknown' });
  });

  it('says today for anything in the last day (its precision)', () => {
    const now = Date.parse('2026-12-06T12:00:00.000Z');
    expect(activeToday(session({}), now)).toBe(true);
    expect(activeToday(session({ lastActiveAt: '2026-12-04T00:00:00.000Z' }), now)).toBe(false);
  });
});

describe('the account’s settings', () => {
  it('applies a change at once, merging the notification preferences', () => {
    const settings = {
      directMessagesFrom: 'everyone',
      notificationPreferences: { pushMessageText: false },
    } as unknown as UserSettingsPayload;
    const changed = withSettingsChange(settings, { directMessagesFrom: 'friends' });
    expect(changed.directMessagesFrom).toBe('friends');
    expect(changed.notificationPreferences).toBe(settings.notificationPreferences);
    const notifying = withSettingsChange(settings, {
      notificationPreferences: { pushMessageText: true },
    });
    expect(notifying.notificationPreferences).toMatchObject({ pushMessageText: true });
  });

  it('offers the privacy choices in the web’s order, with its keys', () => {
    expect(DIRECT_MESSAGE_CHOICES.map((choice) => choice.key)).toEqual([
      'everyone',
      'servers',
      'friends',
    ]);
    expect(PRESENCE_AUDIENCE_CHOICES.map((choice) => choice.value)).toEqual([
      'everyone',
      'friends',
      'mutual_servers',
    ]);
    expect(FRIEND_REQUEST_CHOICES.map((choice) => choice.value)).toEqual([...FRIEND_REQUESTS_FROM]);
    expect(FRIEND_REQUEST_CHOICES.map((choice) => choice.key)).toContain('friendsOfFriends');
  });
});

describe('editing the profile', () => {
  const user = {
    displayName: 'Ada',
    bio: null,
    accentColor: null,
    pronouns: null,
    profileColors: null,
    profileLinks: [{ url: 'https://ada.dev', label: null }],
  };

  it('has nothing to save until something changes', () => {
    const form = profileForm(user, {});
    expect(form.hasChanges).toBe(false);
    expect(form.canSave).toBe(false);
    expect(form.links).toEqual([{ url: 'https://ada.dev', label: '' }]);
  });

  it('sends only what changed of the pronouns, the colours and the links', () => {
    const form = profileForm(user, { displayName: 'Ada L.', pronouns: ' she/her ' });
    expect(form.canSave).toBe(true);
    expect(form.patch).toEqual({
      displayName: 'Ada L.',
      bio: null,
      accentColor: null,
      pronouns: 'she/her',
    });
  });

  it('refuses an empty name and a link that isn’t https', () => {
    expect(profileForm(user, { displayName: '  ' }).canSave).toBe(false);
    const bad = profileForm(user, { profileLinks: [{ url: 'ftp://ada.dev', label: '' }] });
    expect(bad.badLinks).toEqual([true]);
    expect(bad.canSave).toBe(false);
    expect(bad.previewLinks).toEqual([]);
  });

  it('trims the links, drops the empty ones, and keeps pronouns on one line', () => {
    expect(
      linksToSave([
        { url: ' https://a.dev ', label: ' A ' },
        { url: '', label: '' },
      ]),
    ).toEqual([{ url: 'https://a.dev', label: 'A' }]);
    expect(pronounsLine('she\nher')).toBe('she her');
    expect(colorHex(0x10b981)).toBe('#10b981');
    expect(colorHex(null)).toBe('#6d4aff');
  });
});

describe('uploading an image', () => {
  it('knows the formats the API takes and how much each kind weighs at most', () => {
    expect(imageFormatOf('image/jpeg')).toBe('jpeg');
    expect(imageFormatOf('image/gif')).toBe('gif');
    expect(imageFormatOf('image/heic')).toBeNull();
    expect(maxImageBytes('banner')).toBeGreaterThan(0);
  });

  it('asks, puts and confirms, in that order', async () => {
    const calls: string[] = [];
    useTestPlatform({
      request: (url, init) => {
        calls.push(`${init.method} ${url} ${init.body ?? ''}`);
        const body = init.method === 'POST' ? { uploadUrl: 'https://r2/x', key: 'k' } : { id: '1' };
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
      },
    });
    const done = await uploadImage<{ id: string }>(
      '/api/v1/users/@me/avatar',
      { format: 'png', size: 10 },
      (url) => {
        calls.push(`PUT ${url}`);
        return Promise.resolve();
      },
    );
    expect(done).toEqual({ id: '1' });
    expect(calls).toEqual([
      'POST http://api.test/api/v1/users/@me/avatar {"format":"png","size":10}',
      'PUT https://r2/x',
      'PUT http://api.test/api/v1/users/@me/avatar {"key":"k"}',
    ]);
  });
});
