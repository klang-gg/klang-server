/**
 * The only thing the gateway asks LiveKit for: removing someone from a room.
 *
 * Voice state lives here, not in LiveKit (docs/05); but if only the state were deleted,
 * whoever leaves (or loses their session) would stay connected to the audio with the token
 * they already had. An honest client has already disconnected and this does nothing; a
 * modified one stops hearing.
 */
import { voiceRoomName } from '@klang/shared';
import { RoomServiceClient } from 'livekit-server-sdk';

import { env } from './env.js';
import { logger } from './logger.js';

let service: RoomServiceClient | null = null;

function rooms(): RoomServiceClient {
  service ??= new RoomServiceClient(
    env.LIVEKIT_URL.replace(/^ws/, 'http'),
    env.LIVEKIT_API_KEY,
    env.LIVEKIT_API_SECRET,
  );
  return service;
}

/** Removes someone from a channel's room. If they weren't there, nothing happens. */
export function removeFromRoom(guildId: string, channelId: string, userId: string): void {
  void rooms()
    .removeParticipant(voiceRoomName(guildId, channelId), userId)
    .catch((error: unknown) => {
      // "Not in the room" is the normal case: they had already left.
      const message = error instanceof Error ? error.message : String(error);
      if (!/not.?found|does not exist/i.test(message)) {
        logger.warn({ err: error, userId, channelId }, 'could not remove from the LiveKit room');
      }
    });
}
