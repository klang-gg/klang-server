/**
 * Invites to a voice channel (docs/05, voice channel invites): what the button of the
 * card and of the invite page does, and joining voice afterwards.
 *
 * As in Discord: if you're already in the server, "Join" puts you in the voice channel; if
 * not, it joins you to the server and then joins voice. In both cases, only if you can
 * join that channel (`CONNECT`); if not, it leaves you in the server and says so. If you
 * were already in another call, you switch directly (`join` already does it).
 *
 * Here, the pure part (with tests); what actually joins, in `join-from-invite.ts`.
 */
import { Permission, has, type ServerChannel } from '@klang/shared';

/** What an invite's button says and does. */
export type InviteButton =
  /** You're not in the server: join (and, if it's a voice one, join voice afterwards). */
  | 'join'
  /** You're in and it's a text one: go to the server. */
  | 'go'
  /** You're in and it's a voice one: join the voice channel. */
  | 'join-voice'
  /** You're already in that voice channel: nothing to do but go. */
  | 'in-channel';

export function inviteButton(input: {
  readonly isMember: boolean;
  /** The invite's voice channel, or `null` if it's a text one. */
  readonly voiceChannelId: string | null;
  /** The voice channel I'm in now, or `null`. */
  readonly myVoiceChannelId: string | null;
}): InviteButton {
  if (!input.isMember) return 'join';
  if (input.voiceChannelId === null) return 'go';
  return input.myVoiceChannelId === input.voiceChannelId ? 'in-channel' : 'join-voice';
}

/** What happens with voice once inside the server. */
export type VoiceInviteStep = 'join' | 'no-permission' | 'not-found';

/**
 * Whether the invite's voice channel can be joined, with my permissions in it (those of the
 * server the API has just returned or the gateway's one). A channel that isn't in the list
 * is one I don't see (or it was deleted): it isn't joined either.
 */
export function voiceInviteStep(
  channels: readonly Pick<ServerChannel, 'id' | 'type' | 'permissions'>[],
  channelId: string,
): VoiceInviteStep {
  const channel = channels.find((c) => c.id === channelId);
  if (channel?.type !== 'voice') return 'not-found';
  return has(BigInt(channel.permissions), Permission.CONNECT) ? 'join' : 'no-permission';
}
