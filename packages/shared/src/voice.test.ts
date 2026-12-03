import { describe, expect, it } from 'vitest';

import { getEntitlements } from './entitlements.js';
import { ALL_PERMISSIONS, Permission } from './permissions.js';
import {
  allowedVoiceSources,
  moderateVoiceSchema,
  permissionsToModerate,
  canMoveTo,
  screenShareDenial,
  voiceJoinDenial,
  voiceRoomName,
} from './voice.js';

const VIEW_AND_CONNECT = Permission.VIEW_CHANNEL | Permission.CONNECT;
const base: Parameters<typeof voiceJoinDenial>[0] = {
  type: 'voice',
  permissions: VIEW_AND_CONNECT,
  userLimit: null,
  occupants: 0,
  alreadyInside: false,
};

describe('voiceJoinDenial', () => {
  it('requires seeing the channel and CONNECT', () => {
    expect(voiceJoinDenial(base)).toBeNull();
    expect(voiceJoinDenial({ ...base, permissions: Permission.VIEW_CHANNEL })).toBe(
      'no-permission',
    );
    expect(voiceJoinDenial({ ...base, permissions: Permission.CONNECT })).toBe('no-permission');
  });

  it('a text channel is not a voice one, except a DM or group one, which is the call', () => {
    expect(voiceJoinDenial({ ...base, type: 'text' })).toBe('not-voice');
    expect(voiceJoinDenial({ ...base, type: 'text', isPrivate: true })).toBeNull();
    expect(voiceJoinDenial({ ...base, type: 'category', isPrivate: true })).toBe('not-voice');
  });

  it('full is full, except for whoever is already inside or can move people', () => {
    const full: Parameters<typeof voiceJoinDenial>[0] = { ...base, userLimit: 2, occupants: 2 };
    expect(voiceJoinDenial(full)).toBe('full');
    expect(voiceJoinDenial({ ...full, alreadyInside: true })).toBeNull();
    expect(
      voiceJoinDenial({ ...full, permissions: VIEW_AND_CONNECT | Permission.MOVE_MEMBERS }),
    ).toBeNull();
    // Without a limit (0 or null) there is no cap.
    expect(voiceJoinDenial({ ...base, userLimit: 0, occupants: 99 })).toBeNull();
  });
});

describe('allowedVoiceSources', () => {
  it('each permission grants only its source', () => {
    expect(allowedVoiceSources(VIEW_AND_CONNECT)).toEqual([]);
    expect(allowedVoiceSources(Permission.SPEAK)).toEqual(['microphone']);
    expect(allowedVoiceSources(Permission.SCREEN_SHARE)).toEqual([
      'screen_share',
      'screen_share_audio',
    ]);
  });

  it('the camera only in DMs and groups, even with VIDEO in the server', () => {
    expect(allowedVoiceSources(Permission.VIDEO)).toEqual([]);
    expect(allowedVoiceSources(Permission.VIDEO, true)).toEqual(['camera']);
  });

  it('with every permission (as an ADMINISTRATOR resolves) everything is granted', () => {
    expect(allowedVoiceSources(ALL_PERMISSIONS)).toHaveLength(3);
    expect(allowedVoiceSources(ALL_PERMISSIONS, true)).toHaveLength(4);
  });
});

describe('rooms and plans', () => {
  it('a channel room is always the same', () => {
    expect(voiceRoomName('1', '2')).toBe('voice:1:2');
  });

  it('free goes at 96 kbps and an out-of-range tier breaks nothing', () => {
    expect(getEntitlements().maxVoiceBitrate).toBe(96_000);
    expect(getEntitlements({ tier: 2 }).maxVoiceBitrate).toBe(256_000);
    expect(getEntitlements({ tier: 9 }).maxVoiceBitrate).toBe(256_000);
  });
});

describe('screenShareDenial', () => {
  const base: Parameters<typeof screenShareDenial>[0] = {
    permissions: Permission.SCREEN_SHARE,
    inside: true,
    sharingInChannel: 0,
    alreadySharing: false,
    max: 2,
  };

  it('requires being inside and having SCREEN_SHARE', () => {
    expect(screenShareDenial(base)).toBeNull();
    expect(screenShareDenial({ ...base, inside: false })).toBe('not-inside');
    expect(screenShareDenial({ ...base, permissions: Permission.SPEAK })).toBe('no-permission');
  });

  it('the plan sets the cap of screen shares per channel, not counting your own', () => {
    expect(screenShareDenial({ ...base, sharingInChannel: 2 })).toBe('plan-limit');
    expect(screenShareDenial({ ...base, sharingInChannel: 2, alreadySharing: true })).toBeNull();
    expect(screenShareDenial({ ...base, sharingInChannel: 4, max: 5 })).toBeNull();
  });
});

describe('moderating voice', () => {
  it('each change requires its permission, and moving or disconnecting require MOVE_MEMBERS', () => {
    expect(permissionsToModerate({ mute: true })).toEqual([Permission.MUTE_MEMBERS]);
    expect(permissionsToModerate({ deaf: false })).toEqual([Permission.DEAFEN_MEMBERS]);
    expect(permissionsToModerate({ channelId: null })).toEqual([Permission.MOVE_MEMBERS]);
    expect(permissionsToModerate({ channelId: '5', mute: true })).toEqual([
      Permission.MUTE_MEMBERS,
      Permission.MOVE_MEMBERS,
    ]);
  });

  it('an empty request is not valid', () => {
    expect(moderateVoiceSchema.safeParse({}).success).toBe(false);
    expect(moderateVoiceSchema.safeParse({ channelId: null }).success).toBe(true);
  });
});

describe('moving to another channel', () => {
  it('requires MOVE_MEMBERS and being able to join the target yourself', () => {
    const all = Permission.VIEW_CHANNEL | Permission.CONNECT | Permission.MOVE_MEMBERS;
    expect(canMoveTo(all)).toBe(true);
    // Without CONNECT nobody is put in a room you cannot join.
    expect(canMoveTo(all & ~Permission.CONNECT)).toBe(false);
    expect(canMoveTo(all & ~Permission.VIEW_CHANNEL)).toBe(false);
    expect(canMoveTo(all & ~Permission.MOVE_MEMBERS)).toBe(false);
    expect(canMoveTo(0n)).toBe(false);
    // What an ADMINISTRATOR resolves (every bit) works.
    expect(canMoveTo(ALL_PERMISSIONS)).toBe(true);
  });
});
