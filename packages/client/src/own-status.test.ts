import { CUSTOM_STATUS_TEXT_MAX_LENGTH, customStatusInputSchema } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import {
  OWN_STATUS_CHOICES,
  chosenStatus,
  customStatusInput,
  initialExpiry,
  statusEmojiOf,
  statusLine,
} from './own-status.js';

describe('your status', () => {
  it('offers the four statuses in order, explaining the two that change what others get', () => {
    expect(OWN_STATUS_CHOICES.map((choice) => choice.value)).toEqual([
      'online',
      'idle',
      'dnd',
      'invisible',
    ]);
    expect(OWN_STATUS_CHOICES.filter((choice) => choice.explained).map((c) => c.value)).toEqual([
      'dnd',
      'invisible',
    ]);
  });

  it('is the one you picked: invisible stays invisible, offline (nothing yet) is online', () => {
    expect(chosenStatus('invisible')).toBe('invisible');
    expect(chosenStatus('dnd')).toBe('dnd');
    expect(chosenStatus('offline')).toBe('online');
  });
});

describe('the custom status form', () => {
  it('starts clearing as the current one was set: never stays never, anything else is today', () => {
    expect(initialExpiry(null)).toBe('today');
    expect(initialExpiry({ text: 'Out', emoji: null, expiresAt: null })).toBe('never');
    expect(initialExpiry({ text: 'Out', emoji: null, expiresAt: new Date(0).toISOString() })).toBe(
      'today',
    );
  });

  it('keeps a status to one line and to its length', () => {
    expect(statusLine('one\ntwo\r\nthree')).toBe('one two three');
    expect(statusLine('x'.repeat(CUSTOM_STATUS_TEXT_MAX_LENGTH + 10))).toHaveLength(
      CUSTOM_STATUS_TEXT_MAX_LENGTH,
    );
  });

  it('sends nothing without text or emoji', () => {
    expect(
      customStatusInput({ text: '   ', emoji: null, expiry: 'today', timeZone: 'UTC' }),
    ).toBeNull();
  });

  it('sends the trimmed text, the emoji and when it clears, with the time zone only for today', () => {
    const today = customStatusInput({
      text: '  On holiday ',
      emoji: { name: '🏖️' },
      expiry: 'today',
      timeZone: 'Europe/Madrid',
    });
    expect(today).toEqual({
      text: 'On holiday',
      emoji: { name: '🏖️' },
      expiresIn: 'today',
      timeZone: 'Europe/Madrid',
    });
    expect(customStatusSchemaAccepts(today)).toBe(true);

    const emojiOnly = customStatusInput({
      text: '',
      emoji: { id: '123', name: 'party', animated: true },
      expiry: '1h',
      timeZone: 'Europe/Madrid',
    });
    expect(emojiOnly).toEqual({
      text: null,
      emoji: { id: '123', name: 'party', animated: true },
      expiresIn: '1h',
    });
    expect(customStatusSchemaAccepts(emojiOnly)).toBe(true);
  });
});

describe('a status’s emoji from the picker', () => {
  it('keeps the character, or the server’s emoji with animated only when it is', () => {
    expect(statusEmojiOf({ kind: 'unicode', emoji: '🎉' })).toEqual({ name: '🎉' });
    expect(statusEmojiOf({ kind: 'custom', id: '9', name: 'wave', animated: false })).toEqual({
      id: '9',
      name: 'wave',
    });
    expect(statusEmojiOf({ kind: 'custom', id: '9', name: 'wave', animated: true })).toEqual({
      id: '9',
      name: 'wave',
      animated: true,
    });
  });
});

/** What the API checks (`PATCH /users/@me`): the form never sends what it would refuse. */
function customStatusSchemaAccepts(input: unknown): boolean {
  return customStatusInputSchema.safeParse(input).success;
}
