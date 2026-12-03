/**
 * Gateway opcodes and close codes (docs/03-protocolo-gateway.md).
 *
 * The gaps in the numbering (5, 8) are deliberate: they are reserved and never
 * filled, so a number never means two different things depending on the version.
 */
export const Opcode = {
  /** S→C. An event. Carries `t` and `s`. */
  DISPATCH: 0,
  /** C→S. Heartbeat. */
  HEARTBEAT: 1,
  /** C→S. Initial authentication. */
  IDENTIFY: 2,
  /** C→S. The user changes their status. */
  PRESENCE_UPDATE: 3,
  /** C→S. Join, leave or mute yourself in a voice channel. */
  VOICE_STATE_UPDATE: 4,
  /** C→S. Resume the session after a drop. */
  RESUME: 6,
  /** S→C. The server asks the client to reconnect. */
  RECONNECT: 7,
  /** S→C. Session not resumable. `d` says whether retrying the resume is worth it. */
  INVALID_SESSION: 9,
  /** S→C. First frame of every connection. */
  HELLO: 10,
  /** S→C. */
  HEARTBEAT_ACK: 11,
  /** C→S. */
  TYPING_START: 12,
  /** C→S. Request the members of a large guild. */
  REQUEST_MEMBERS: 13,
} as const;

export type Opcode = (typeof Opcode)[keyof typeof Opcode];

const CLIENT_OPCODES = new Set<number>([
  Opcode.HEARTBEAT,
  Opcode.IDENTIFY,
  Opcode.PRESENCE_UPDATE,
  Opcode.VOICE_STATE_UPDATE,
  Opcode.RESUME,
  Opcode.TYPING_START,
  Opcode.REQUEST_MEMBERS,
]);

/** May the client send this opcode? Anything not in the list is closed with 4001. */
export function isClientOpcode(op: number): op is Opcode {
  return CLIENT_OPCODES.has(op);
}

/**
 * Close codes. The client decides what to do with each one, so changing them
 * breaks old clients: they are only ever added.
 */
export const CloseCode = {
  UNKNOWN_ERROR: 4000,
  INVALID_OPCODE: 4001,
  INVALID_PAYLOAD: 4002,
  NOT_AUTHENTICATED: 4003,
  INVALID_TOKEN: 4004,
  ALREADY_AUTHENTICATED: 4005,
  INVALID_SEQUENCE: 4007,
  RATE_LIMITED: 4008,
  SESSION_EXPIRED: 4009,
  /** A platform sanction (phase 6) bars them from the app: no reconnecting, no resuming. */
  ACCOUNT_SANCTIONED: 4010,
  /** The account was deleted or has a deletion pending (phase 9): its sessions are no longer valid. */
  ACCOUNT_DELETED: 4011,
  /**
   * The password was changed from another device, signing out the other sessions: this
   * connection's session is no longer valid. Straight to sign-in, no reconnecting.
   */
  SESSION_REVOKED: 4012,
  /**
   * No IDENTIFY or RESUME within `IDENTIFY_TIMEOUT_MS` of the HELLO (0.0.22). Nothing is wrong
   * with the account: reconnect and identify from scratch.
   */
  IDENTIFY_TIMEOUT: 4013,
  /**
   * The person opened more than `MAX_SESSIONS_PER_USER` sessions at once (0.0.22): the oldest
   * one is closed. No reconnecting: it would close the next oldest, and so on in a loop.
   */
  TOO_MANY_SESSIONS: 4014,
} as const;

export type CloseCode = (typeof CloseCode)[keyof typeof CloseCode];

/** Reasons as text, only for the logs. The number is enough for the client. */
export const CLOSE_REASONS: Record<CloseCode, string> = {
  [CloseCode.UNKNOWN_ERROR]: 'unknown error',
  [CloseCode.INVALID_OPCODE]: 'invalid opcode',
  [CloseCode.INVALID_PAYLOAD]: 'invalid payload',
  [CloseCode.NOT_AUTHENTICATED]: 'not authenticated',
  [CloseCode.INVALID_TOKEN]: 'invalid token',
  [CloseCode.ALREADY_AUTHENTICATED]: 'already authenticated',
  [CloseCode.INVALID_SEQUENCE]: 'invalid sequence in resume',
  [CloseCode.RATE_LIMITED]: 'too many requests',
  [CloseCode.SESSION_EXPIRED]: 'session expired',
  [CloseCode.ACCOUNT_SANCTIONED]: 'account sanctioned',
  [CloseCode.ACCOUNT_DELETED]: 'account deleted',
  [CloseCode.SESSION_REVOKED]: 'session closed from another device',
  [CloseCode.IDENTIFY_TIMEOUT]: 'no identify in time',
  [CloseCode.TOO_MANY_SESSIONS]: 'too many sessions open',
};

/**
 * Closes after which you must **not** reconnect: retrying doesn't fix the problem, the user
 * has to sign in again (or, after `TOO_MANY_SESSIONS`, reload by hand: reconnecting on its
 * own would close another session).
 */
const FATAL: ReadonlySet<number> = new Set([
  CloseCode.NOT_AUTHENTICATED,
  CloseCode.INVALID_TOKEN,
  CloseCode.ACCOUNT_SANCTIONED,
  CloseCode.ACCOUNT_DELETED,
  CloseCode.SESSION_REVOKED,
  CloseCode.TOO_MANY_SESSIONS,
]);

export function shouldReconnect(code: number): boolean {
  return !FATAL.has(code);
}

/** After these closes the `session_id` is no longer valid: back to IDENTIFY. */
const NOT_RESUMABLE: ReadonlySet<number> = new Set([
  CloseCode.INVALID_OPCODE,
  CloseCode.INVALID_PAYLOAD,
  CloseCode.ALREADY_AUTHENTICATED,
  CloseCode.INVALID_SEQUENCE,
  CloseCode.SESSION_EXPIRED,
  CloseCode.IDENTIFY_TIMEOUT,
]);

export function canResumeAfter(code: number): boolean {
  return !NOT_RESUMABLE.has(code);
}
