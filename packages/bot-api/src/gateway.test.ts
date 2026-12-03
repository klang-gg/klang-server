import {
  GatewayCloseCodes,
  GatewayOpcodes,
  type GatewayHelloData,
  type GatewayReadyDispatchData,
} from 'discord-api-types/v10';
import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  ApiCloseCode,
  ApiGatewayOp,
  dispatchFrame,
  gatewayBotInfo,
  gatewayInfo,
  gatewayQuerySchema,
  HEARTBEAT_INTERVAL_MS,
  heartbeatAckFrame,
  heartbeatDataSchema,
  heartbeatRequestFrame,
  helloFrame,
  identifyDataSchema,
  identifyProblem,
  incomingFrameSchema,
  invalidSessionFrame,
  isReconnectableClose,
  isResumeWithoutSession,
  presenceDataSchema,
  readyData,
  reconnectFrame,
  resumeDataSchema,
  supportsGatewayVersion,
} from './gateway.js';
import { compatId } from './ids.js';
import { ApiIntent } from './intents.js';
import { BOT_ID, botUser, GUILD_ID } from './testing/fixtures.js';
import { toApiReadyApplication, toApiUser } from './users.js';

describe('the numbers are Discord’s', () => {
  it('opcodes and close codes, as discord-api-types', () => {
    expect(ApiGatewayOp).toEqual({
      DISPATCH: GatewayOpcodes.Dispatch,
      HEARTBEAT: GatewayOpcodes.Heartbeat,
      IDENTIFY: GatewayOpcodes.Identify,
      PRESENCE_UPDATE: GatewayOpcodes.PresenceUpdate,
      VOICE_STATE_UPDATE: GatewayOpcodes.VoiceStateUpdate,
      RESUME: GatewayOpcodes.Resume,
      RECONNECT: GatewayOpcodes.Reconnect,
      REQUEST_GUILD_MEMBERS: GatewayOpcodes.RequestGuildMembers,
      INVALID_SESSION: GatewayOpcodes.InvalidSession,
      HELLO: GatewayOpcodes.Hello,
      HEARTBEAT_ACK: GatewayOpcodes.HeartbeatAck,
    });
    expect(ApiCloseCode).toEqual({
      UNKNOWN_ERROR: GatewayCloseCodes.UnknownError,
      UNKNOWN_OPCODE: GatewayCloseCodes.UnknownOpcode,
      DECODE_ERROR: GatewayCloseCodes.DecodeError,
      NOT_AUTHENTICATED: GatewayCloseCodes.NotAuthenticated,
      AUTHENTICATION_FAILED: GatewayCloseCodes.AuthenticationFailed,
      ALREADY_AUTHENTICATED: GatewayCloseCodes.AlreadyAuthenticated,
      INVALID_SEQ: GatewayCloseCodes.InvalidSeq,
      RATE_LIMITED: GatewayCloseCodes.RateLimited,
      SESSION_TIMED_OUT: GatewayCloseCodes.SessionTimedOut,
      INVALID_SHARD: GatewayCloseCodes.InvalidShard,
      SHARDING_REQUIRED: GatewayCloseCodes.ShardingRequired,
      INVALID_API_VERSION: GatewayCloseCodes.InvalidAPIVersion,
      INVALID_INTENTS: GatewayCloseCodes.InvalidIntents,
      DISALLOWED_INTENTS: GatewayCloseCodes.DisallowedIntents,
    });
  });

  it('after 4004 and 4010-4014 a library doesn’t reconnect', () => {
    for (const code of [4004, 4010, 4011, 4012, 4013, 4014])
      expect(isReconnectableClose(code)).toBe(false);
    for (const code of [4000, 4001, 4002, 4003, 4005, 4007, 4008, 4009, 1000]) {
      expect(isReconnectableClose(code)).toBe(true);
    }
  });
});

describe('frames that go out', () => {
  it('HELLO with the 41.25 s heartbeat', () => {
    const hello = helloFrame();
    expectTypeOf(hello.d).toExtend<GatewayHelloData>();
    expect(hello).toEqual({
      op: 10,
      d: { heartbeat_interval: HEARTBEAT_INTERVAL_MS },
      s: null,
      t: null,
    });
    expect(HEARTBEAT_INTERVAL_MS).toBe(41_250);
    expect(helloFrame(1000).d.heartbeat_interval).toBe(1000);
  });

  it('ACK, heartbeat request, reconnect, invalid session and dispatch', () => {
    expect(heartbeatAckFrame()).toEqual({ op: 11, d: null, s: null, t: null });
    expect(heartbeatRequestFrame()).toEqual({ op: 1, d: null, s: null, t: null });
    expect(reconnectFrame()).toEqual({ op: 7, d: null, s: null, t: null });
    expect(invalidSessionFrame(false)).toEqual({ op: 9, d: false, s: null, t: null });
    expect(dispatchFrame('RESUMED', 7, null)).toEqual({ op: 0, d: null, s: 7, t: 'RESUMED' });
  });

  it('READY: v10, the bot, its guilds unavailable, no DMs, the session and its application', () => {
    const user = toApiUser(botUser, { self: true });
    const data = readyData({
      user,
      guildIds: [GUILD_ID],
      sessionId: 'abc',
      resumeGatewayUrl: 'wss://bot-gateway.klang.gg',
      application: toApiReadyApplication({ id: BOT_ID, flags: 1 << 19 }),
      shard: [0, 1],
    });
    expectTypeOf(data).toExtend<Omit<GatewayReadyDispatchData, 'application'>>();
    expect(data).toEqual({
      v: 10,
      user,
      guilds: [{ id: compatId(GUILD_ID), unavailable: true }],
      // Always there and empty: JDA's READY handler reads it as a required array.
      private_channels: [],
      session_id: 'abc',
      resume_gateway_url: 'wss://bot-gateway.klang.gg',
      shard: [0, 1],
      application: { id: compatId(BOT_ID), flags: 1 << 19 },
    });
    const withoutShard = readyData({
      user,
      guildIds: [],
      sessionId: 'x',
      resumeGatewayUrl: 'wss://x',
      application: { id: '1', flags: 0 },
    });
    expect('shard' in withoutShard).toBe(false);
  });

  it('GET /gateway and /gateway/bot: one shard, one at a time, 1000 a day', () => {
    expect(gatewayInfo('wss://bot-gateway.klang.gg')).toEqual({
      url: 'wss://bot-gateway.klang.gg',
    });
    expect(gatewayBotInfo('wss://g', { remaining: 998, resetAfterMs: 1234.4 })).toEqual({
      url: 'wss://g',
      shards: 1,
      session_start_limit: { total: 1000, remaining: 998, reset_after: 1234, max_concurrency: 1 },
    });
    const clamped = gatewayBotInfo('wss://g', { remaining: 5000, resetAfterMs: -5 });
    expect(clamped.session_start_limit.remaining).toBe(1000);
    expect(clamped.session_start_limit.reset_after).toBe(0);
    expect(
      gatewayBotInfo('wss://g', { remaining: -1, resetAfterMs: 0 }).session_start_limit.remaining,
    ).toBe(0);
  });
});

describe('what comes in', () => {
  const identify = {
    token: 'token',
    properties: { os: 'linux', browser: 'discord.js', device: 'discord.js' },
    intents: ApiIntent.GUILDS | ApiIntent.GUILD_MESSAGES,
  };

  it('a frame is an opcode and its data', () => {
    expect(incomingFrameSchema.safeParse({ op: 1, d: 5 }).success).toBe(true);
    expect(incomingFrameSchema.safeParse({ op: 2, d: {}, s: null, t: null }).success).toBe(true);
    expect(incomingFrameSchema.safeParse({ d: 5 }).success).toBe(false);
    expect(incomingFrameSchema.safeParse({ op: 'x' }).success).toBe(false);
    expect(heartbeatDataSchema.safeParse(null).success).toBe(true);
    expect(heartbeatDataSchema.safeParse(-1).success).toBe(false);
  });

  it('IDENTIFY: the defaults (large_threshold 50) and the limits', () => {
    const parsed = identifyDataSchema.parse(identify);
    expect(parsed.large_threshold).toBe(50);
    expect(identifyDataSchema.parse({ ...identify, properties: {} }).properties).toEqual({
      os: '',
      browser: '',
      device: '',
    });
    expect(identifyDataSchema.safeParse({ ...identify, large_threshold: 251 }).success).toBe(false);
    expect(identifyDataSchema.safeParse({ ...identify, shard: [0] }).success).toBe(false);
    expect(identifyDataSchema.safeParse({ ...identify, intents: undefined }).success).toBe(false);
    expect(
      identifyDataSchema.safeParse({ ...identify, presence: { status: 'online', activities: [] } })
        .success,
    ).toBe(true);
  });

  it('what an IDENTIFY can’t have: other shards, intents', () => {
    const parsed = identifyDataSchema.parse(identify);
    expect(identifyProblem(parsed, 0)).toBeNull();
    expect(identifyProblem({ ...parsed, shard: [0, 1] }, 0)).toBeNull();
    expect(identifyProblem({ ...parsed, compress: false }, 0)).toBeNull();
    // discord.py always sends it, next to its transport compression: ignored.
    expect(identifyProblem({ ...parsed, compress: true }, 0)).toBeNull();
    expect(identifyProblem({ ...parsed, shard: [1, 2] }, 0)).toBe(4010);
    expect(identifyProblem({ ...parsed, shard: [0, 2] }, 0)).toBe(4010);
    expect(identifyProblem({ ...parsed, intents: ApiIntent.MESSAGE_CONTENT }, 0)).toBe(4014);
    expect(identifyProblem({ ...parsed, intents: 1 << 17 }, 0)).toBe(4013);
  });

  it('RESUME and the presence', () => {
    expect(resumeDataSchema.safeParse({ token: 't', session_id: 's', seq: 3 }).success).toBe(true);
    expect(resumeDataSchema.safeParse({ token: 't', session_id: '', seq: 3 }).success).toBe(false);
    // What discord.py sends after its IDENTIFY was closed: a session it never got.
    expect(isResumeWithoutSession({ token: 't', session_id: null, seq: null })).toBe(true);
    expect(isResumeWithoutSession({ token: 't' })).toBe(true);
    expect(isResumeWithoutSession({ token: 't', session_id: 's', seq: null })).toBe(false);
    expect(isResumeWithoutSession({ session_id: null })).toBe(false);
    expect(isResumeWithoutSession(null)).toBe(false);
    expect(isResumeWithoutSession([])).toBe(false);
    expect(presenceDataSchema.parse({ status: 'idle' })).toEqual({
      status: 'idle',
      activities: [],
      afk: false,
    });
    expect(presenceDataSchema.safeParse({ status: 'away' }).success).toBe(false);
  });

  it('the URL’s query: v9 and v10 (or none), JSON only, the two stream compressions', () => {
    expect(
      gatewayQuerySchema.parse({ v: '10', encoding: 'json', compress: 'zstd-stream' }),
    ).toEqual({
      v: 10,
      encoding: 'json',
      compress: 'zstd-stream',
    });
    expect(gatewayQuerySchema.parse({})).toEqual({ encoding: 'json' });
    expect(gatewayQuerySchema.safeParse({ encoding: 'etf' }).success).toBe(false);
    expect(supportsGatewayVersion(undefined)).toBe(true);
    expect(supportsGatewayVersion(9)).toBe(true);
    expect(supportsGatewayVersion(10)).toBe(true);
    expect(supportsGatewayVersion(8)).toBe(false);
  });
});
