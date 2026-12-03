import { describe, expect, it } from 'vitest';

import { ALL_PERMISSIONS, Permission } from './permissions.js';
import {
  VOICE_STATUS_MAX_LENGTH,
  voiceStatusLength,
  voiceStatusDenial,
  setVoiceStatusSchema,
} from './voice-state.js';

const parse = (status: unknown) => setVoiceStatusSchema.safeParse({ status });

describe('setVoiceStatusSchema', () => {
  it('trims the spaces at the ends and keeps the inner ones', () => {
    expect(parse('  Ranked,  no molestar  ').data).toEqual({ status: 'Ranked,  no molestar' });
  });

  it('empty, only spaces or null means removing it', () => {
    expect(parse('').data).toEqual({ status: null });
    expect(parse('   ').data).toEqual({ status: null });
    expect(parse(null).data).toEqual({ status: null });
  });

  it('counts emojis as one: a hundred fit even if they take double in UTF-16', () => {
    const hundred = '🎮'.repeat(VOICE_STATUS_MAX_LENGTH);
    expect(voiceStatusLength(hundred)).toBe(100);
    expect(parse(hundred).success).toBe(true);
    expect(parse(`${hundred}a`).success).toBe(false);
    expect(parse('a'.repeat(VOICE_STATUS_MAX_LENGTH)).success).toBe(true);
    expect(parse('a'.repeat(VOICE_STATUS_MAX_LENGTH + 1)).success).toBe(false);
  });

  it('one line: no line breaks, tabs or control characters', () => {
    expect(parse('Viendo\nla final').success).toBe(false);
    expect(parse('Viendo\r\nla final').success).toBe(false);
    expect(parse('Viendo\tla final').success).toBe(false);
    expect(parse('Viendo\u0007la final').success).toBe(false);
    // The trailing line break is trimmed before checking: that is not a break inside.
    expect(parse('Viendo la final\n').data).toEqual({ status: 'Viendo la final' });
  });

  it('no marks that flip the text, but with composite emojis', () => {
    expect(parse('hola‮adios').success).toBe(false);
    expect(parse('hola⁧adios').success).toBe(false);
    expect(parse('👨‍👩‍👧 en familia').success).toBe(true);
  });

  it('a server emoji is text like any other', () => {
    expect(parse('<:gato:123456789012345678> de caza').data).toEqual({
      status: '<:gato:123456789012345678> de caza',
    });
  });

  it('accepts nothing but text', () => {
    expect(parse(42).success).toBe(false);
    expect(setVoiceStatusSchema.safeParse({}).success).toBe(false);
  });
});

describe('voiceStatusDenial', () => {
  const speak = Permission.VIEW_CHANNEL | Permission.CONNECT | Permission.SPEAK;
  const inside = { mute: false };

  it('being inside and able to speak, it is set and removed', () => {
    expect(
      voiceStatusDenial({ permissions: speak, voiceState: inside, occupants: 1, clear: false }),
    ).toBeNull();
    expect(
      voiceStatusDenial({ permissions: speak, voiceState: inside, occupants: 1, clear: true }),
    ).toBeNull();
  });

  it('from outside, no; without SPEAK, no; muted by a moderator, no', () => {
    expect(
      voiceStatusDenial({ permissions: speak, voiceState: null, occupants: 3, clear: false }),
    ).toBe('no-permission');
    expect(
      voiceStatusDenial({
        permissions: Permission.VIEW_CHANNEL | Permission.CONNECT,
        voiceState: inside,
        occupants: 1,
        clear: false,
      }),
    ).toBe('no-permission');
    expect(
      voiceStatusDenial({
        permissions: speak,
        voiceState: { mute: true },
        occupants: 1,
        clear: true,
      }),
    ).toBe('no-permission');
  });

  it('with MANAGE_CHANNELS, from outside too', () => {
    const manage = Permission.VIEW_CHANNEL | Permission.MANAGE_CHANNELS;
    expect(
      voiceStatusDenial({ permissions: manage, voiceState: null, occupants: 2, clear: false }),
    ).toBeNull();
    expect(
      voiceStatusDenial({ permissions: manage, voiceState: null, occupants: 0, clear: true }),
    ).toBeNull();
  });

  it('in an empty channel a new one is not set: it belongs to the ongoing call', () => {
    const manage = Permission.VIEW_CHANNEL | Permission.MANAGE_CHANNELS;
    expect(
      voiceStatusDenial({ permissions: manage, voiceState: null, occupants: 0, clear: false }),
    ).toBe('empty-channel');
  });

  it('the owner and ADMINISTRATOR, who come out of computePermissions with every bit', () => {
    expect(
      voiceStatusDenial({
        permissions: ALL_PERMISSIONS,
        voiceState: null,
        occupants: 1,
        clear: false,
      }),
    ).toBeNull();
  });
});
