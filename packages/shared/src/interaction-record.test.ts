import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  answerDeadlineMember,
  deferredDeadlineMember,
  ephemeralMessageKey,
  generateInteractionToken,
  hashInteractionToken,
  interactionAckKey,
  interactionAckSchema,
  interactionOriginalKey,
  interactionOriginalSchema,
  looksLikeInteractionToken,
  parseStored,
  interactionKey,
  interactionTokenKey,
  interactionModalKey,
  interactionModalSchema,
  isCommandRecord,
  parseInteractionRecord,
  type InteractionRecord,
} from './interaction-record.js';

const RECORD: InteractionRecord = {
  v: 1,
  id: '251291084997754880',
  applicationId: '251291082682499072',
  type: 2,
  commandId: '251291082682499100',
  commandType: 1,
  commandName: 'dado',
  guildId: '251291082682499200',
  guildType: 'server',
  channelId: '251291082682499300',
  userId: '251291082682499400',
  targetId: null,
  nonce: 'tab-1',
  tokenHash: 'a'.repeat(64),
  delivery: 'gateway',
  answered: false,
  originalMessageId: null,
  createdAt: 1_795_602_063_427,
  deadline: 1_795_602_066_427,
};

describe('the interaction record in Valkey', () => {
  it('keys', () => {
    expect(interactionKey(10n)).toBe('interaction:10');
    expect(interactionTokenKey('ab')).toBe('interaction-token:ab');
    expect(interactionAckKey(10n)).toBe('interaction-ack:10');
    expect(interactionOriginalKey('10')).toBe('interaction-original:10');
    expect(ephemeralMessageKey(11n)).toBe('ephemeral-message:11');
    expect(answerDeadlineMember('10')).toBe('t:10');
    expect(deferredDeadlineMember(10n)).toBe('d:10');
  });

  it('the answer’s values: who won, and the original message', () => {
    expect(parseStored(interactionAckSchema, '{"s":"timeout"}')).toEqual({ s: 'timeout' });
    expect(parseStored(interactionAckSchema, '{"s":"answered","type":5,"ephemeral":true}')).toEqual(
      { s: 'answered', type: 5, ephemeral: true },
    );
    // 0.0.27: the callbacks of components and modals (6, 7, 9); never 1, 10 or 12.
    for (const type of [6, 7, 9]) {
      expect(
        parseStored(
          interactionAckSchema,
          `{"s":"answered","type":${String(type)},"ephemeral":false}`,
        ),
      ).toEqual({ s: 'answered', type, ephemeral: false });
    }
    for (const type of [1, 10, 12]) {
      expect(
        parseStored(
          interactionAckSchema,
          `{"s":"answered","type":${String(type)},"ephemeral":false}`,
        ),
      ).toBeNull();
    }
    expect(parseStored(interactionAckSchema, 'nope')).toBeNull();
    expect(parseStored(interactionAckSchema, null)).toBeNull();
    expect(parseStored(interactionOriginalSchema, '{"id":"12","ephemeral":false}')).toEqual({
      id: '12',
      ephemeral: false,
    });
    expect(parseStored(interactionOriginalSchema, '{"pending":true}')).toEqual({ pending: true });
    expect(parseStored(interactionOriginalSchema, '{"deleted":true}')).toEqual({ deleted: true });
  });

  it('a token: random, url-safe, 96 characters; its hash is the SHA-256 in hex', () => {
    const token = generateInteractionToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{96}$/);
    expect(looksLikeInteractionToken(token)).toBe(true);
    // An incoming webhook's token has 64: the shared routes tell them apart by this (U6).
    expect(looksLikeInteractionToken('a'.repeat(64))).toBe(false);
    expect(looksLikeInteractionToken(`${'a'.repeat(95)}=`)).toBe(false);
    expect(generateInteractionToken()).not.toBe(token);
    expect(hashInteractionToken(token)).toBe(createHash('sha256').update(token).digest('hex'));
  });

  it('parses what the API writes, and nothing else', () => {
    expect(parseInteractionRecord(JSON.stringify(RECORD))).toEqual(RECORD);
    expect(parseInteractionRecord(null)).toBeNull();
    expect(parseInteractionRecord('not json')).toBeNull();
    // A command's record is still `v: 1` (a 0.0.26 API reads it); 2 parses too, 3 doesn't.
    expect(parseInteractionRecord(JSON.stringify({ ...RECORD, v: 2 }))?.v).toBe(2);
    expect(parseInteractionRecord(JSON.stringify({ ...RECORD, v: 3 }))).toBeNull();
    expect(parseInteractionRecord(JSON.stringify({ ...RECORD, tokenHash: 'short' }))).toBeNull();
    // U6 adds the person's language; a record without it still reads.
    expect(parseInteractionRecord(JSON.stringify({ ...RECORD, language: 'es' }))?.language).toBe(
      'es',
    );
    expect(parseInteractionRecord(JSON.stringify({ ...RECORD, language: 'xx' }))).toBeNull();
  });
});

describe('components and modals in the record (0.0.27)', () => {
  const {
    commandId: _id,
    commandType: _type,
    commandName: _name,
    targetId: _target,
    ...base
  } = RECORD;
  const component = {
    ...base,
    v: 2,
    type: 3,
    messageId: '251291082682499500',
    ephemeral: false,
    customId: 'role:red',
    componentType: 3,
    values: ['red'],
  };
  const submit = {
    ...base,
    v: 2,
    type: 5,
    modalInteractionId: '251291084997754000',
    messageId: null,
    customId: 'signup',
    fields: [
      { customId: 'name', componentType: 4, value: 'Ana' },
      { customId: 'who', componentType: 5, values: ['251291082682499400'] },
    ],
  };

  it('a 0.0.26 record (v 1, a command) still parses, and is a command', () => {
    const record = parseInteractionRecord(JSON.stringify(RECORD));
    expect(record).toEqual(RECORD);
    expect(record !== null && isCommandRecord(record)).toBe(true);
  });

  it('a component (3) and a modal sent (5), with v 2', () => {
    const pressed = parseInteractionRecord(JSON.stringify(component));
    expect(pressed).toEqual(component);
    expect(pressed !== null && isCommandRecord(pressed)).toBe(false);
    expect(parseInteractionRecord(JSON.stringify({ ...component, values: undefined }))).toEqual({
      ...component,
      values: undefined,
    });
    expect(parseInteractionRecord(JSON.stringify(submit))).toEqual(submit);
  });

  it('types 3 and 5 need v 2 and their fields', () => {
    expect(parseInteractionRecord(JSON.stringify({ ...component, v: 1 }))).toBeNull();
    expect(parseInteractionRecord(JSON.stringify({ ...submit, v: 1 }))).toBeNull();
    expect(parseInteractionRecord(JSON.stringify({ ...component, customId: '' }))).toBeNull();
    expect(parseInteractionRecord(JSON.stringify({ ...component, componentType: 4 }))).toBeNull();
    expect(
      parseInteractionRecord(JSON.stringify({ ...submit, modalInteractionId: 'x' })),
    ).toBeNull();
    // A component's record has no command.
    expect(parseInteractionRecord(JSON.stringify({ ...component, type: 2 }))).toBeNull();
  });

  it('the modal a bot opened: its key and its shape', () => {
    expect(interactionModalKey(10n)).toBe('interaction-modal:10');
    const stored = {
      v: 1,
      applicationId: '251291082682499072',
      userId: '251291082682499400',
      customId: 'signup',
      title: 'Sign up',
      components: [
        {
          type: 18,
          id: 1,
          label: 'Name',
          component: { type: 4, id: 2, customId: 'name', style: 1 },
        },
        { type: 10, id: 3, content: 'Thanks!' },
      ],
    };
    expect(parseStored(interactionModalSchema, JSON.stringify(stored))).toEqual(stored);
    expect(parseStored(interactionModalSchema, JSON.stringify({ ...stored, v: 2 }))).toBeNull();
    expect(
      parseStored(
        interactionModalSchema,
        JSON.stringify({ ...stored, components: [{ type: 17, components: [] }] }),
      ),
    ).toBeNull();
  });
});
