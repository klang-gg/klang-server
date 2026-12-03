/**
 * A connection's state machine, as a pure function.
 *
 * It doesn't touch sockets, Valkey or the clock: it takes the state and a frame, and returns
 * the new state plus a list of actions that someone else runs. That way the whole
 * protocol —which is where it's decided whether the app feels good or bad— can be tested
 * without starting anything.
 */
import {
  CloseCode,
  Opcode,
  clientFrameSchema,
  clientPresenceUpdateSchema,
  clientVoiceStateUpdateSchema,
  identifyPayloadSchema,
  isClientOpcode,
  requestMembersPayloadSchema,
  resumePayloadSchema,
  type ClientPresenceUpdate,
  type ClientVoiceStateUpdate,
  type RequestMembersPayload,
} from '@klang/protocol';

export type ConnectionState =
  /** HELLO has been sent and IDENTIFY or RESUME is awaited. */
  | { readonly phase: 'handshake'; readonly sessionId: string }
  /** Authenticated. `seq` is the last sequence number emitted. */
  | {
      readonly phase: 'ready';
      readonly sessionId: string;
      readonly userId: bigint;
      readonly seq: number;
    };

export type Action =
  | { readonly type: 'send'; readonly frame: unknown }
  | { readonly type: 'close'; readonly code: CloseCode }
  | { readonly type: 'identify'; readonly token: string }
  | {
      readonly type: 'resume';
      readonly token: string;
      readonly sessionId: string;
      readonly seq: number;
    }
  | { readonly type: 'presence'; readonly presence: ClientPresenceUpdate }
  | { readonly type: 'requestMembers'; readonly request: RequestMembersPayload }
  | { readonly type: 'voiceState'; readonly voice: ClientVoiceStateUpdate }
  | { readonly type: 'heartbeat' };

export interface Transition {
  readonly state: ConnectionState;
  readonly actions: readonly Action[];
}

function close(state: ConnectionState, code: CloseCode): Transition {
  return { state, actions: [{ type: 'close', code }] };
}

export function initialState(sessionId: string): ConnectionState {
  return { phase: 'handshake', sessionId };
}

/**
 * Processes a frame from the client.
 *
 * `raw` is what arrived over the socket, unparsed. Anything that doesn't fit is closed
 * with its code: there's never an attempt to guess what the client meant.
 */
export function receive(state: ConnectionState, raw: string): Transition {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return close(state, CloseCode.INVALID_PAYLOAD);
  }

  const frame = clientFrameSchema.safeParse(parsed);
  if (!frame.success) return close(state, CloseCode.INVALID_PAYLOAD);

  const { op, d } = frame.data;
  if (!isClientOpcode(op)) return close(state, CloseCode.INVALID_OPCODE);

  switch (op) {
    case Opcode.HEARTBEAT:
      // It's answered even during the handshake: otherwise, a slow client that takes a
      // while to identify would think it's dead and close the connection by itself.
      return { state, actions: [{ type: 'heartbeat' }] };

    case Opcode.IDENTIFY: {
      if (state.phase === 'ready') return close(state, CloseCode.ALREADY_AUTHENTICATED);

      const payload = identifyPayloadSchema.safeParse(d);
      if (!payload.success) return close(state, CloseCode.INVALID_PAYLOAD);

      return { state, actions: [{ type: 'identify', token: payload.data.token }] };
    }

    case Opcode.RESUME: {
      if (state.phase === 'ready') return close(state, CloseCode.ALREADY_AUTHENTICATED);

      const payload = resumePayloadSchema.safeParse(d);
      if (!payload.success) return close(state, CloseCode.INVALID_PAYLOAD);

      return {
        state,
        actions: [
          {
            type: 'resume',
            token: payload.data.token,
            sessionId: payload.data.sessionId,
            seq: payload.data.seq,
          },
        ],
      };
    }

    case Opcode.PRESENCE_UPDATE: {
      if (state.phase !== 'ready') return close(state, CloseCode.NOT_AUTHENTICATED);

      const payload = clientPresenceUpdateSchema.safeParse(d);
      if (!payload.success) return close(state, CloseCode.INVALID_PAYLOAD);

      return { state, actions: [{ type: 'presence', presence: payload.data }] };
    }

    // The opcodes the client may send but that nobody handles yet are silently
    // ignored: closing the connection over something the protocol allows would be
    // worse than doing nothing.
    case Opcode.REQUEST_MEMBERS: {
      if (state.phase !== 'ready') return close(state, CloseCode.NOT_AUTHENTICATED);

      const payload = requestMembersPayloadSchema.safeParse(d);
      if (!payload.success) return close(state, CloseCode.INVALID_PAYLOAD);

      return { state, actions: [{ type: 'requestMembers', request: payload.data }] };
    }

    case Opcode.VOICE_STATE_UPDATE: {
      if (state.phase !== 'ready') return close(state, CloseCode.NOT_AUTHENTICATED);

      const payload = clientVoiceStateUpdateSchema.safeParse(d);
      if (!payload.success) return close(state, CloseCode.INVALID_PAYLOAD);

      return { state, actions: [{ type: 'voiceState', voice: payload.data }] };
    }

    case Opcode.TYPING_START:
      if (state.phase !== 'ready') return close(state, CloseCode.NOT_AUTHENTICATED);
      return { state, actions: [] };

    default:
      return close(state, CloseCode.INVALID_OPCODE);
  }
}

/** Moves the connection to authenticated after a good IDENTIFY. */
export function authenticated(
  state: ConnectionState,
  userId: bigint,
  sessionId: string,
): ConnectionState {
  return { phase: 'ready', sessionId, userId, seq: 0 };
}

/** Resumes a session: its `seq` is kept, which is what prevents duplicates. */
export function resumed(userId: bigint, sessionId: string, seq: number): ConnectionState {
  return { phase: 'ready', sessionId, userId, seq };
}

/** Reserves the next sequence number. It's per session, never global. */
export function nextSeq(state: ConnectionState): { state: ConnectionState; seq: number } {
  if (state.phase !== 'ready') throw new Error('Cannot number an event without a session.');

  const seq = state.seq + 1;
  return { state: { ...state, seq }, seq };
}
