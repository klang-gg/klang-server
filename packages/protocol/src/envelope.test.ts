import { MIN_WEB_VERSION } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import {
  HEARTBEAT_INTERVAL,
  MEMBERS_CHUNK_LIMIT,
  hello,
  helloPayloadSchema,
  requestMembersPayloadSchema,
} from './envelope.js';
import { guildMembersChunkPayloadSchema } from './events.js';
import { Opcode } from './opcodes.js';

describe('HELLO', () => {
  it('carries the oldest web the gateway serves', () => {
    const frame = hello('session-1');
    expect(frame.op).toBe(Opcode.HELLO);
    expect(helloPayloadSchema.parse(frame.d)).toEqual({
      heartbeatInterval: HEARTBEAT_INTERVAL,
      sessionId: 'session-1',
      minWebVersion: MIN_WEB_VERSION,
    });
  });

  it('a gateway before 0.0.21 sends it without the minimum, and that is still valid', () => {
    expect(
      helloPayloadSchema.safeParse({ heartbeatInterval: HEARTBEAT_INTERVAL, sessionId: 's' })
        .success,
    ).toBe(true);
  });
});

describe('REQUEST_MEMBERS', () => {
  const guildId = '123456789012345678';
  const valid = (d: unknown) => requestMembersPayloadSchema.safeParse(d).success;

  it('takes a page, a search, who is online and some people', () => {
    expect(valid({ guildId })).toBe(true);
    expect(valid({ guildId, after: '1', limit: 50 })).toBe(true);
    expect(valid({ guildId, query: 'ana', nonce: 'b1' })).toBe(true);
    expect(valid({ guildId, online: true, nonce: 'o1' })).toBe(true);
    expect(valid({ guildId, userIds: ['1', '2'] })).toBe(true);
  });

  it('online and userIds go alone', () => {
    expect(valid({ guildId, online: true, userIds: ['1'] })).toBe(false);
    expect(valid({ guildId, online: true, after: '1' })).toBe(false);
    expect(valid({ guildId, online: true, limit: 10 })).toBe(false);
    expect(valid({ guildId, online: true, query: 'ana' })).toBe(false);
    expect(valid({ guildId, userIds: ['1'], after: '1' })).toBe(false);
    expect(valid({ guildId, userIds: ['1'], query: 'ana' })).toBe(false);
    expect(valid({ guildId, online: false })).toBe(false);
  });

  it('userIds are between 1 and 100 snowflakes', () => {
    expect(valid({ guildId, userIds: [] })).toBe(false);
    expect(valid({ guildId, userIds: ['ana'] })).toBe(false);
    const many = Array.from({ length: MEMBERS_CHUNK_LIMIT + 1 }, (_, index) => String(index + 1));
    expect(valid({ guildId, userIds: many.slice(0, MEMBERS_CHUNK_LIMIT) })).toBe(true);
    expect(valid({ guildId, userIds: many })).toBe(false);
  });
});

describe('GUILD_MEMBERS_CHUNK', () => {
  const chunk = {
    guildId: '1',
    members: [],
    nextCursor: null,
    query: null,
    nonce: null,
    activities: [],
  };

  it('says which kind it answers, and one without it is still valid (a gateway before 0.0.32)', () => {
    expect(guildMembersChunkPayloadSchema.parse({ ...chunk, online: true })).toMatchObject({
      online: true,
    });
    expect(guildMembersChunkPayloadSchema.parse({ ...chunk, userIds: ['2'] })).toMatchObject({
      userIds: ['2'],
    });
    expect(guildMembersChunkPayloadSchema.safeParse(chunk).success).toBe(true);
  });
});
