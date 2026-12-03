/**
 * Errors on the bots' side (docs/12, 5.2 and appendix C): Discord's JSON codes, separate from the
 * HTTP status, in `{ code, message, errors? }`. Libraries turn `code` into error classes and bots
 * compare the number, so a Klang error goes out with its Discord pair, or `0` with its message:
 * never a number invented in Discord's range.
 */
import { ERROR_MESSAGES, ErrorCode } from '@klang/shared';

/** The JSON codes Klang uses, with Discord's numbers (checked against `discord-api-types`). */
export const ApiJsonError = {
  GENERAL: 0,
  UNKNOWN_APPLICATION: 10002,
  UNKNOWN_CHANNEL: 10003,
  UNKNOWN_GUILD: 10004,
  UNKNOWN_INVITE: 10006,
  UNKNOWN_MEMBER: 10007,
  UNKNOWN_MESSAGE: 10008,
  UNKNOWN_OVERWRITE: 10009,
  UNKNOWN_ROLE: 10011,
  UNKNOWN_USER: 10013,
  UNKNOWN_EMOJI: 10014,
  UNKNOWN_WEBHOOK: 10015,
  UNKNOWN_SESSION: 10020,
  UNKNOWN_BAN: 10026,
  UNKNOWN_GIFT_CODE: 10038,
  UNKNOWN_TEMPLATE: 10057,
  UNKNOWN_STICKER: 10060,
  UNKNOWN_INTERACTION: 10062,
  UNKNOWN_COMMAND: 10063,
  UNKNOWN_COMMAND_PERMISSIONS: 10066,
  BOTS_CANNOT_USE: 20001,
  ONLY_BOTS: 20002,
  NOT_AUTHORIZED_ON_APPLICATION: 20012,
  SLOWMODE: 20016,
  MAX_GUILDS: 30001,
  MAX_PINS: 30003,
  MAX_WEBHOOKS: 30007,
  MAX_EMOJIS: 30008,
  MAX_REACTIONS: 30010,
  MAX_APPLICATION_COMMANDS: 30032,
  MAX_DAILY_COMMAND_CREATES: 30034,
  MAX_STICKERS: 30039,
  UNAUTHORIZED: 40001,
  VERIFY_ACCOUNT: 40002,
  REQUEST_ENTITY_TOO_LARGE: 40005,
  ALREADY_ACKNOWLEDGED: 40060,
  MISSING_ACCESS: 50001,
  CANNOT_EDIT_OTHERS_MESSAGE: 50005,
  EMPTY_MESSAGE: 50006,
  CANNOT_MESSAGE_USER: 50007,
  NOT_A_TEXT_CHANNEL: 50008,
  VERIFICATION_TOO_HIGH: 50009,
  MISSING_PERMISSIONS: 50013,
  SYSTEM_MESSAGE: 50021,
  INVALID_CHANNEL_TYPE: 50024,
  TOO_OLD_TO_BULK_DELETE: 50034,
  INVALID_FORM_BODY: 50035,
  ARCHIVED_THREAD: 50083,
  INVALID_JSON: 50109,
  TWO_FACTOR_REQUIRED: 60003,
  OVERLOADED: 130000,
  CANNOT_REPLY_WITHOUT_HISTORY: 160002,
  THREAD_ALREADY_CREATED: 160004,
  THREAD_LOCKED: 160005,
  MAX_ACTIVE_THREADS: 160006,
  AUTOMOD_BLOCKED: 200000,
  POLL_EXPIRED: 520001,
  CANNOT_EDIT_POLL: 520003,
} as const;

export type ApiJsonError = (typeof ApiJsonError)[keyof typeof ApiJsonError];

interface Pair {
  readonly code: ApiJsonError;
  /** Discord's status when it's fixed; without it, the one Klang's route gave. */
  readonly status?: number;
  /**
   * For a `50035` about one field (a name already used): the field its `errors` names, with
   * Klang's message there.
   */
  readonly field?: string;
}

/**
 * Klang codes with a Discord pair (appendix C). The rest go out as `0` with Klang's message and
 * status: plans, sanctions, themes, games… have no pair.
 */
const PAIRS: Partial<Record<ErrorCode, Pair>> = {
  [ErrorCode.SERVICE_UNAVAILABLE]: { code: ApiJsonError.OVERLOADED, status: 503 },

  [ErrorCode.INVALID_BODY]: { code: ApiJsonError.INVALID_FORM_BODY, status: 400 },
  [ErrorCode.INVALID_QUERY]: { code: ApiJsonError.INVALID_FORM_BODY, status: 400 },
  [ErrorCode.INVALID_PARAMS]: { code: ApiJsonError.INVALID_FORM_BODY, status: 400 },
  [ErrorCode.INVALID_PAYLOAD]: { code: ApiJsonError.INVALID_FORM_BODY, status: 400 },
  [ErrorCode.MESSAGE_NOT_PINNABLE]: { code: ApiJsonError.SYSTEM_MESSAGE, status: 400 },
  [ErrorCode.THREAD_ALREADY_EXISTS]: { code: ApiJsonError.THREAD_ALREADY_CREATED, status: 400 },
  // A name another emoji or sticker of the server has (0.0.29): the form error, on `name`.
  [ErrorCode.EMOJI_NAME_TAKEN]: {
    code: ApiJsonError.INVALID_FORM_BODY,
    status: 400,
    field: 'name',
  },
  [ErrorCode.STICKER_NAME_TAKEN]: {
    code: ApiJsonError.INVALID_FORM_BODY,
    status: 400,
    field: 'name',
  },
  [ErrorCode.THREAD_NOT_ALLOWED]: { code: ApiJsonError.INVALID_CHANNEL_TYPE, status: 400 },

  [ErrorCode.UNAUTHENTICATED]: { code: ApiJsonError.UNAUTHORIZED, status: 401 },
  [ErrorCode.INVALID_CREDENTIALS]: { code: ApiJsonError.UNAUTHORIZED, status: 401 },
  [ErrorCode.SESSION_EXPIRED]: { code: ApiJsonError.UNAUTHORIZED, status: 401 },
  [ErrorCode.EMAIL_NOT_VERIFIED]: { code: ApiJsonError.VERIFY_ACCOUNT, status: 403 },
  [ErrorCode.TWO_FACTOR_REQUIRED]: { code: ApiJsonError.TWO_FACTOR_REQUIRED, status: 403 },

  [ErrorCode.MISSING_ACCESS]: { code: ApiJsonError.MISSING_ACCESS, status: 403 },
  [ErrorCode.MISSING_PERMISSIONS]: { code: ApiJsonError.MISSING_PERMISSIONS, status: 403 },
  [ErrorCode.BLOCKED_BY_USER]: { code: ApiJsonError.CANNOT_MESSAGE_USER, status: 403 },
  [ErrorCode.NOT_FRIENDS]: { code: ApiJsonError.CANNOT_MESSAGE_USER, status: 403 },
  [ErrorCode.NO_MUTUAL_SERVER]: { code: ApiJsonError.CANNOT_MESSAGE_USER, status: 403 },
  // Timed out: in Discord it's simply the permissions it loses.
  [ErrorCode.MEMBER_TIMED_OUT]: { code: ApiJsonError.MISSING_PERMISSIONS, status: 403 },
  [ErrorCode.AUTOMOD_BLOCKED]: { code: ApiJsonError.AUTOMOD_BLOCKED, status: 400 },
  [ErrorCode.VERIFICATION_REQUIRED]: { code: ApiJsonError.VERIFICATION_TOO_HIGH, status: 403 },
  [ErrorCode.ACCOUNT_TOO_NEW]: { code: ApiJsonError.VERIFICATION_TOO_HIGH, status: 403 },
  [ErrorCode.THREAD_LOCKED]: { code: ApiJsonError.THREAD_LOCKED, status: 403 },

  [ErrorCode.UNKNOWN_USER]: { code: ApiJsonError.UNKNOWN_USER, status: 404 },
  [ErrorCode.UNKNOWN_GUILD]: { code: ApiJsonError.UNKNOWN_GUILD, status: 404 },
  [ErrorCode.UNKNOWN_CHANNEL]: { code: ApiJsonError.UNKNOWN_CHANNEL, status: 404 },
  [ErrorCode.UNKNOWN_MESSAGE]: { code: ApiJsonError.UNKNOWN_MESSAGE, status: 404 },
  [ErrorCode.UNKNOWN_ROLE]: { code: ApiJsonError.UNKNOWN_ROLE, status: 404 },
  [ErrorCode.UNKNOWN_INVITE]: { code: ApiJsonError.UNKNOWN_INVITE, status: 404 },
  [ErrorCode.UNKNOWN_EMOJI]: { code: ApiJsonError.UNKNOWN_EMOJI, status: 404 },
  [ErrorCode.UNKNOWN_WEBHOOK]: { code: ApiJsonError.UNKNOWN_WEBHOOK, status: 404 },
  [ErrorCode.UNKNOWN_SESSION]: { code: ApiJsonError.UNKNOWN_SESSION, status: 404 },
  [ErrorCode.UNKNOWN_GIFT_CODE]: { code: ApiJsonError.UNKNOWN_GIFT_CODE, status: 404 },
  [ErrorCode.UNKNOWN_DISCORD_TEMPLATE]: { code: ApiJsonError.UNKNOWN_TEMPLATE, status: 404 },
  [ErrorCode.UNKNOWN_STICKER]: { code: ApiJsonError.UNKNOWN_STICKER, status: 404 },
  [ErrorCode.UNKNOWN_APPLICATION]: { code: ApiJsonError.UNKNOWN_APPLICATION, status: 404 },

  [ErrorCode.SLOWMODE_ACTIVE]: { code: ApiJsonError.SLOWMODE, status: 429 },
  [ErrorCode.PINS_LIMIT_REACHED]: { code: ApiJsonError.MAX_PINS, status: 400 },
  [ErrorCode.EMOJI_LIMIT_REACHED]: { code: ApiJsonError.MAX_EMOJIS, status: 400 },
  [ErrorCode.STICKER_LIMIT_REACHED]: { code: ApiJsonError.MAX_STICKERS, status: 400 },
  [ErrorCode.REACTION_LIMIT_REACHED]: { code: ApiJsonError.MAX_REACTIONS, status: 400 },
  [ErrorCode.WEBHOOK_LIMIT_REACHED]: { code: ApiJsonError.MAX_WEBHOOKS, status: 400 },
  [ErrorCode.THREAD_LIMIT_REACHED]: { code: ApiJsonError.MAX_ACTIVE_THREADS, status: 400 },
  // A bot in as many servers as it can be: Discord's "maximum guilds" (also 100 there).
  [ErrorCode.BOT_GUILD_LIMIT_REACHED]: { code: ApiJsonError.MAX_GUILDS, status: 400 },

  // Polls (0.0.27, U12): a message without one is an unknown message, as Discord has it.
  [ErrorCode.UNKNOWN_POLL]: { code: ApiJsonError.UNKNOWN_MESSAGE, status: 404 },
  [ErrorCode.POLL_CLOSED]: { code: ApiJsonError.POLL_EXPIRED, status: 400 },
  [ErrorCode.POLL_NOT_EDITABLE]: { code: ApiJsonError.CANNOT_EDIT_POLL, status: 400 },
};

/** A Klang code's Discord pair: its JSON code and, if fixed, its status. */
export function apiErrorPair(code: ErrorCode): { code: ApiJsonError; status: number | null } {
  const pair = PAIRS[code];
  return { code: pair?.code ?? ApiJsonError.GENERAL, status: pair?.status ?? null };
}

/** Discord's nested `errors`: each field's path down to `_errors`. */
export interface ApiFieldErrors {
  [key: string]: ApiFieldErrors | { code: string; message: string }[] | undefined;
  _errors?: { code: string; message: string }[];
}

/** A Discord-shaped error body. */
export interface ApiErrorBody {
  code: number;
  message: string;
  errors?: ApiFieldErrors;
}

/** An error ready to send: the HTTP status and the body. */
export interface ApiErrorResponse {
  status: number;
  body: ApiErrorBody;
}

/** A body by hand, for the errors that aren't a Klang code (`50006` empty message, `50109`…). */
export function apiError(status: number, code: ApiJsonError, message: string): ApiErrorResponse {
  return { status, body: { code, message } };
}

/** What Klang's error handler has (`ApiError`): its code, its status and its details. */
export function toApiErrorResponse(
  code: ErrorCode,
  status: number,
  details?: unknown,
): ApiErrorResponse {
  const pair = apiErrorPair(code);
  const field = PAIRS[code]?.field;
  if (field !== undefined) {
    // Discord's form error, with Klang's sentence on the field it's about.
    return {
      status: pair.status ?? status,
      body: {
        code: pair.code,
        message: ERROR_MESSAGES[ErrorCode.INVALID_BODY],
        errors: issuesToApiErrors([
          { path: [field], code: 'custom', message: ERROR_MESSAGES[code] },
        ]),
      },
    };
  }
  const body: ApiErrorBody = { code: pair.code, message: ERROR_MESSAGES[code] };
  if (pair.code === ApiJsonError.INVALID_FORM_BODY) {
    const errors = detailsToApiErrors(details);
    if (errors !== null) body.errors = errors;
  }
  return { status: pair.status ?? status, body };
}

/** A field problem: where (its path) and what. Zod's issues have this shape. */
export interface FieldIssue {
  readonly path: readonly PropertyKey[];
  readonly code: string;
  readonly message: string;
  readonly input?: unknown;
  readonly origin?: string;
}

/**
 * Field problems (Zod's issues) as Discord's nested `errors`: `{ content: { _errors: [{ code,
 * message }] } }`, arrays by index. The inner codes say the kind of problem in Discord's words
 * where there's a clear one (required, too long, too short, not one of the choices, a number out
 * of range); anything else is `INVALID`.
 */
export function issuesToApiErrors(issues: readonly FieldIssue[]): ApiFieldErrors {
  const root: ApiFieldErrors = {};
  for (const issue of issues) {
    let node = root;
    for (const key of issue.path) {
      const name = String(key);
      const next = node[name];
      if (next === undefined || Array.isArray(next)) {
        const created: ApiFieldErrors = {};
        node[name] = created;
        node = created;
      } else {
        node = next;
      }
    }
    (node._errors ??= []).push({ code: innerCode(issue), message: issue.message });
  }
  return root;
}

function innerCode(issue: FieldIssue): string {
  switch (issue.code) {
    case 'invalid_type':
    case 'invalid_union':
      // With `reportInput` (`parseApiInput`), a missing field is the only one without an input.
      return issue.input === undefined ? 'BASE_TYPE_REQUIRED' : 'INVALID';
    case 'too_big':
      return issue.origin === 'number' || issue.origin === 'bigint'
        ? 'NUMBER_TYPE_MAX'
        : 'BASE_TYPE_MAX_LENGTH';
    case 'too_small':
      return issue.origin === 'number' || issue.origin === 'bigint'
        ? 'NUMBER_TYPE_MIN'
        : 'BASE_TYPE_MIN_LENGTH';
    case 'invalid_value':
      return 'BASE_TYPE_CHOICES';
    default:
      return 'INVALID';
  }
}

/**
 * The `details` Klang's error handler attaches to an invalid body (`[{ path: 'a.b', message }]`,
 * apps/api/src/errors.ts) as Discord's `errors`. `null` if they aren't that.
 */
function detailsToApiErrors(details: unknown): ApiFieldErrors | null {
  if (!Array.isArray(details)) return null;
  const issues: FieldIssue[] = [];
  for (const item of details) {
    if (typeof item !== 'object' || item === null) continue;
    const { path, message } = item as { path?: unknown; message?: unknown };
    if (typeof path !== 'string' || typeof message !== 'string') continue;
    issues.push({ path: path === '' ? [] : path.split('.'), code: 'custom', message });
  }
  return issues.length === 0 ? null : issuesToApiErrors(issues);
}

/** `50035` from Zod's issues: what `/api/v10` answers to a body, query or params that don't fit. */
export function invalidFormBody(issues: readonly FieldIssue[]): ApiErrorResponse {
  return {
    status: 400,
    body: {
      code: ApiJsonError.INVALID_FORM_BODY,
      message: ERROR_MESSAGES[ErrorCode.INVALID_BODY],
      errors: issuesToApiErrors(issues),
    },
  };
}

/**
 * What answers a route that doesn't exist (docs/07: never a `500`): Discord's own body for it,
 * which some libraries recognise.
 */
export const NOT_FOUND_RESPONSE: ApiErrorResponse = {
  status: 404,
  body: { code: ApiJsonError.GENERAL, message: '404: Not Found' },
};

/** A missing, malformed, revoked or suspended token, and `BOTS_ENABLED` off: the same 401. */
export const UNAUTHORIZED_RESPONSE: ApiErrorResponse = {
  status: 401,
  body: { code: ApiJsonError.GENERAL, message: '401: Unauthorized' },
};

/** A body that isn't JSON: `50109`. */
export const INVALID_JSON_RESPONSE: ApiErrorResponse = apiError(
  400,
  ApiJsonError.INVALID_JSON,
  'The request body is not valid JSON.',
);

/** A message with nothing to show (no text, embeds nor sticker): `50006`. */
export const EMPTY_MESSAGE_RESPONSE: ApiErrorResponse = apiError(
  400,
  ApiJsonError.EMPTY_MESSAGE,
  'A message needs text, an embed or a sticker.',
);

/**
 * A `429` body (docs/12, 5.3): seconds to wait with decimals, whether it's the global limit, and
 * which scope (the `X-RateLimit-Scope` header goes apart, from the route).
 */
export function rateLimitedBody(
  retryAfterMs: number,
  global: boolean,
): { message: string; retry_after: number; global: boolean } {
  return {
    message: ERROR_MESSAGES[ErrorCode.RATE_LIMITED],
    retry_after: Math.max(0, Math.ceil(retryAfterMs)) / 1000,
    global,
  };
}
