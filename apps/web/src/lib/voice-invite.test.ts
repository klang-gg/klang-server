import { Permission } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { inviteButton, voiceInviteStep } from './voice-invite.js';

describe('inviteButton', () => {
  it('outside the server, join, whether voice or text', () => {
    expect(inviteButton({ isMember: false, voiceChannelId: null, myVoiceChannelId: null })).toBe(
      'join',
    );
    expect(inviteButton({ isMember: false, voiceChannelId: '7', myVoiceChannelId: null })).toBe(
      'join',
    );
  });

  it('inside, a text one takes you to the server and a voice one puts you in the channel', () => {
    expect(inviteButton({ isMember: true, voiceChannelId: null, myVoiceChannelId: '7' })).toBe(
      'go',
    );
    expect(inviteButton({ isMember: true, voiceChannelId: '7', myVoiceChannelId: null })).toBe(
      'join-voice',
    );
  });

  it('in another call, you switch; in the same one, you are already there', () => {
    expect(inviteButton({ isMember: true, voiceChannelId: '7', myVoiceChannelId: '8' })).toBe(
      'join-voice',
    );
    expect(inviteButton({ isMember: true, voiceChannelId: '7', myVoiceChannelId: '7' })).toBe(
      'in-channel',
    );
  });
});

describe('voiceInviteStep', () => {
  const withPermissions = (permissions: bigint) => [
    { id: '1', type: 'text' as const, permissions: String(Permission.VIEW_CHANNEL) },
    { id: '7', type: 'voice' as const, permissions: String(permissions) },
  ];

  it('with CONNECT you join', () => {
    expect(
      voiceInviteStep(withPermissions(Permission.VIEW_CHANNEL | Permission.CONNECT), '7'),
    ).toBe('join');
  });

  it('without CONNECT, no: you stay in the server', () => {
    expect(voiceInviteStep(withPermissions(Permission.VIEW_CHANNEL), '7')).toBe('no-permission');
  });

  it('a channel you do not see, that was deleted or that is not a voice one does not exist', () => {
    expect(voiceInviteStep(withPermissions(Permission.CONNECT), '99')).toBe('not-found');
    expect(voiceInviteStep(withPermissions(Permission.CONNECT), '1')).toBe('not-found');
  });
});
