import { ErrorCode, MESSAGE_MAX_LENGTH, createMessageSchema } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import {
  MESSAGE_COUNTER_FROM,
  isMessageTooLong,
  mayReachCounter,
  messageLength,
} from './message-length.js';

describe('a message against its length limit', () => {
  it('no counter far from the limit; from 80 % on, the counter', () => {
    expect(MESSAGE_COUNTER_FROM).toBe(3200);
    expect(messageLength('hola')).toEqual({ length: 4, counting: false, over: 0 });
    expect(messageLength('a'.repeat(3199)).counting).toBe(false);
    expect(messageLength('a'.repeat(3200))).toEqual({ length: 3200, counting: true, over: 0 });
  });

  it('the limit itself still goes; one more is over, by how many', () => {
    expect(messageLength('a'.repeat(MESSAGE_MAX_LENGTH)).over).toBe(0);
    expect(messageLength('a'.repeat(4618))).toEqual({ length: 4618, counting: true, over: 618 });
  });

  it('counts what the API counts: code points, as its schema’s `max`', () => {
    // An emoji like 🐛 is two UTF-16 units but one code point, for Zod as here.
    const atLimit = '🐛'.repeat(MESSAGE_MAX_LENGTH);
    expect(messageLength(atLimit)).toEqual({ length: 4000, counting: true, over: 0 });
    expect(createMessageSchema.safeParse({ content: atLimit }).success).toBe(true);
    const over = `${atLimit}🐛`;
    expect(messageLength(over).over).toBe(1);
    expect(createMessageSchema.safeParse({ content: over }).success).toBe(false);
    // A combining accent is its own code point: an e with an acute written as two is two.
    const accents = `e${String.fromCharCode(0x301)}`.repeat(2001);
    expect(messageLength(accents).over).toBe(2);
    expect(createMessageSchema.safeParse({ content: accents }).success).toBe(false);
    // A lone half of a pair counts as one, as for Zod.
    expect(messageLength('\ud83d').length).toBe(1);
  });
});

describe('whether the composer needs the wire form to count', () => {
  it('a short text without mentions, channels or emojis: certainly not', () => {
    expect(mayReachCounter('hola, ¿qué tal?')).toBe(false);
    expect(mayReachCounter('a'.repeat(3199))).toBe(false);
    expect(mayReachCounter('a'.repeat(3200))).toBe(true);
  });

  it('with signs that grow on going out, as soon as they could reach it', () => {
    // 100 mentions of `@a` are 300 characters typed and 2300 sent: still below.
    expect(mayReachCounter('@a '.repeat(100))).toBe(false);
    // 1000 of them are 3000 typed and up to 23 000 sent.
    expect(mayReachCounter('@a '.repeat(1000))).toBe(true);
    // 140 of them reach the counter once sent, and the ceiling says so: a no is never wrong.
    expect(messageLength('<@12345678901234567890> '.repeat(140)).counting).toBe(true);
    expect(mayReachCounter('@a '.repeat(140))).toBe(true);
  });
});

describe('telling a message refused for its length from the rest', () => {
  it('the API’s 400 with a problem on `content` is too long', () => {
    const issues = createMessageSchema.safeParse({ content: 'a'.repeat(4618) }).error?.issues ?? [];
    // What the API's error handler sends: each issue's path joined with dots.
    const details = issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }));
    expect(isMessageTooLong(ErrorCode.INVALID_BODY, details)).toBe(true);
  });

  it('an empty message, another field, another code: no', () => {
    expect(
      isMessageTooLong(ErrorCode.INVALID_BODY, { content: 'An empty message isn’t a message.' }),
    ).toBe(false);
    expect(isMessageTooLong(ErrorCode.INVALID_BODY, [{ path: 'replyToId', message: 'x' }])).toBe(
      false,
    );
    expect(isMessageTooLong(ErrorCode.INVALID_BODY, undefined)).toBe(false);
    expect(isMessageTooLong(ErrorCode.MISSING_PERMISSIONS, [{ path: 'content' }])).toBe(false);
  });
});
