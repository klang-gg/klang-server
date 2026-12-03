import { ERROR_MESSAGES, ErrorCode } from '@klang/shared';
import { RESTJSONErrorCodes } from 'discord-api-types/v10';
import { describe, expect, it } from 'vitest';

import {
  apiError,
  apiErrorPair,
  ApiJsonError,
  EMPTY_MESSAGE_RESPONSE,
  INVALID_JSON_RESPONSE,
  invalidFormBody,
  issuesToApiErrors,
  NOT_FOUND_RESPONSE,
  rateLimitedBody,
  toApiErrorResponse,
  UNAUTHORIZED_RESPONSE,
} from './errors.js';

const DISCORD_CODES = new Set(
  Object.values(RESTJSONErrorCodes).filter((value): value is number => typeof value === 'number'),
);

describe('the map (docs/12, appendix C)', () => {
  it('every JSON code Klang uses exists in Discord’s list', () => {
    for (const code of Object.values(ApiJsonError)) expect(DISCORD_CODES.has(code)).toBe(true);
  });

  it('every Klang code goes out as a real Discord code (or 0), never an invented one', () => {
    for (const code of Object.values(ErrorCode)) {
      const pair = apiErrorPair(code);
      expect(DISCORD_CODES.has(pair.code)).toBe(true);
      if (pair.status !== null) expect(pair.status).toBeGreaterThanOrEqual(400);
    }
  });

  it.each([
    [ErrorCode.UNKNOWN_CHANNEL, 10003, 404],
    [ErrorCode.UNKNOWN_GUILD, 10004, 404],
    [ErrorCode.UNKNOWN_INVITE, 10006, 404],
    [ErrorCode.UNKNOWN_MESSAGE, 10008, 404],
    [ErrorCode.UNKNOWN_ROLE, 10011, 404],
    [ErrorCode.UNKNOWN_USER, 10013, 404],
    [ErrorCode.UNKNOWN_EMOJI, 10014, 404],
    [ErrorCode.UNKNOWN_WEBHOOK, 10015, 404],
    [ErrorCode.UNKNOWN_STICKER, 10060, 404],
    [ErrorCode.UNKNOWN_APPLICATION, 10002, 404],
    [ErrorCode.SLOWMODE_ACTIVE, 20016, 429],
    [ErrorCode.PINS_LIMIT_REACHED, 30003, 400],
    [ErrorCode.EMOJI_LIMIT_REACHED, 30008, 400],
    [ErrorCode.REACTION_LIMIT_REACHED, 30010, 400],
    [ErrorCode.WEBHOOK_LIMIT_REACHED, 30007, 400],
    [ErrorCode.BOT_GUILD_LIMIT_REACHED, 30001, 400],
    [ErrorCode.UNAUTHENTICATED, 40001, 401],
    [ErrorCode.MISSING_ACCESS, 50001, 403],
    [ErrorCode.MISSING_PERMISSIONS, 50013, 403],
    [ErrorCode.MEMBER_TIMED_OUT, 50013, 403],
    [ErrorCode.BLOCKED_BY_USER, 50007, 403],
    [ErrorCode.NOT_FRIENDS, 50007, 403],
    [ErrorCode.NO_MUTUAL_SERVER, 50007, 403],
    [ErrorCode.INVALID_BODY, 50035, 400],
    [ErrorCode.INVALID_QUERY, 50035, 400],
    [ErrorCode.INVALID_PARAMS, 50035, 400],
    [ErrorCode.MESSAGE_NOT_PINNABLE, 50021, 400],
    [ErrorCode.THREAD_NOT_ALLOWED, 50024, 400],
    [ErrorCode.THREAD_LOCKED, 160005, 403],
    [ErrorCode.AUTOMOD_BLOCKED, 200000, 400],
    [ErrorCode.SERVICE_UNAVAILABLE, 130000, 503],
  ])('Klang %i → Discord %i (%i)', (klang, discord, status) => {
    const response = toApiErrorResponse(klang, 418);
    expect(response.status).toBe(status);
    expect(response.body.code).toBe(discord);
  });

  it('a Klang code without a pair: 0, Klang’s message and status', () => {
    expect(toApiErrorResponse(ErrorCode.PLAN_LIMIT_REACHED, 403)).toEqual({
      status: 403,
      body: { code: 0, message: ERROR_MESSAGES[ErrorCode.PLAN_LIMIT_REACHED] },
    });
    expect(toApiErrorResponse(ErrorCode.INTERNAL_ERROR, 500).body.code).toBe(0);
  });
});

describe('the body', () => {
  it('an invalid body with Klang’s details carries Discord’s nested errors', () => {
    const response = toApiErrorResponse(ErrorCode.INVALID_BODY, 400, [
      { path: 'content', message: 'Too long.' },
      { path: 'embeds.0.title', message: 'Too long.' },
      { path: '', message: 'Root.' },
      'junk',
      null,
      { path: 1, message: 'x' },
    ]);
    expect(response).toEqual({
      status: 400,
      body: {
        code: 50035,
        message: ERROR_MESSAGES[ErrorCode.INVALID_BODY],
        errors: {
          _errors: [{ code: 'INVALID', message: 'Root.' }],
          content: { _errors: [{ code: 'INVALID', message: 'Too long.' }] },
          embeds: { 0: { title: { _errors: [{ code: 'INVALID', message: 'Too long.' }] } } },
        },
      },
    });
  });

  it.each([ErrorCode.STICKER_NAME_TAKEN, ErrorCode.EMOJI_NAME_TAKEN])(
    'a name already used (%i) is a 50035 on name, with Klang’s sentence there',
    (code) => {
      expect(toApiErrorResponse(code, 400, { name: 'party' })).toEqual({
        status: 400,
        body: {
          code: 50035,
          message: ERROR_MESSAGES[ErrorCode.INVALID_BODY],
          errors: { name: { _errors: [{ code: 'INVALID', message: ERROR_MESSAGES[code] }] } },
        },
      });
    },
  );

  it('without usable details, no errors field', () => {
    expect('errors' in toApiErrorResponse(ErrorCode.INVALID_BODY, 400).body).toBe(false);
    expect('errors' in toApiErrorResponse(ErrorCode.INVALID_BODY, 400, ['x']).body).toBe(false);
    expect(
      'errors' in
        toApiErrorResponse(ErrorCode.MISSING_ACCESS, 403, [{ path: 'a', message: 'b' }]).body,
    ).toBe(false);
  });

  it('Zod’s issues: path by index, inner codes by kind', () => {
    expect(
      issuesToApiErrors([
        { path: ['content'], code: 'too_big', origin: 'string', message: 'a' },
        { path: ['content'], code: 'too_small', origin: 'string', message: 'b' },
        { path: ['flags'], code: 'too_big', origin: 'number', message: 'c' },
        { path: ['limit'], code: 'too_small', origin: 'bigint', message: 'd' },
        { path: ['parse', 0], code: 'invalid_value', message: 'e' },
        { path: ['nonce'], code: 'invalid_type', input: undefined, message: 'f' },
        { path: ['tts'], code: 'invalid_type', input: 'x', message: 'g' },
        { path: ['x'], code: 'custom', message: 'h' },
        { path: ['x', 'y'], code: 'custom', message: 'i' },
      ]),
    ).toEqual({
      content: {
        _errors: [
          { code: 'BASE_TYPE_MAX_LENGTH', message: 'a' },
          { code: 'BASE_TYPE_MIN_LENGTH', message: 'b' },
        ],
      },
      flags: { _errors: [{ code: 'NUMBER_TYPE_MAX', message: 'c' }] },
      limit: { _errors: [{ code: 'NUMBER_TYPE_MIN', message: 'd' }] },
      parse: { 0: { _errors: [{ code: 'BASE_TYPE_CHOICES', message: 'e' }] } },
      nonce: { _errors: [{ code: 'BASE_TYPE_REQUIRED', message: 'f' }] },
      tts: { _errors: [{ code: 'INVALID', message: 'g' }] },
      x: {
        _errors: [{ code: 'INVALID', message: 'h' }],
        y: { _errors: [{ code: 'INVALID', message: 'i' }] },
      },
    });
  });

  it('a field literally named _errors (no schema has one) nests instead of throwing', () => {
    expect(
      issuesToApiErrors([
        { path: [], code: 'custom', message: 'a' },
        { path: ['_errors'], code: 'custom', message: 'b' },
      ]),
    ).toEqual({ _errors: { _errors: [{ code: 'INVALID', message: 'b' }] } });
  });

  it('a 50035 from issues', () => {
    expect(invalidFormBody([{ path: ['a'], code: 'custom', message: 'x' }])).toEqual({
      status: 400,
      body: {
        code: 50035,
        message: ERROR_MESSAGES[ErrorCode.INVALID_BODY],
        errors: { a: { _errors: [{ code: 'INVALID', message: 'x' }] } },
      },
    });
  });
});

describe('the fixed answers', () => {
  it('404 and 401 as Discord’s, never a 500', () => {
    expect(NOT_FOUND_RESPONSE).toEqual({
      status: 404,
      body: { code: 0, message: '404: Not Found' },
    });
    expect(UNAUTHORIZED_RESPONSE).toEqual({
      status: 401,
      body: { code: 0, message: '401: Unauthorized' },
    });
    expect(INVALID_JSON_RESPONSE.body.code).toBe(50109);
    expect(EMPTY_MESSAGE_RESPONSE).toMatchObject({ status: 400, body: { code: 50006 } });
    expect(apiError(403, ApiJsonError.CANNOT_MESSAGE_USER, 'No.')).toEqual({
      status: 403,
      body: { code: 50007, message: 'No.' },
    });
  });

  it('a 429: seconds with decimals and whether it’s global', () => {
    expect(rateLimitedBody(1234.2, true)).toEqual({
      message: ERROR_MESSAGES[ErrorCode.RATE_LIMITED],
      retry_after: 1.235,
      global: true,
    });
    expect(rateLimitedBody(-5, false)).toMatchObject({ retry_after: 0, global: false });
  });
});
