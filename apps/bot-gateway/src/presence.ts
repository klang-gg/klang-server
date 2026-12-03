/**
 * A connected bot shows as connected (docs/03, the bot gateway, op 3), with the same keys and
 * the same announcement as a person (apps/gateway/src/presence.ts): the member lists and the
 * online counts read Valkey's `presence:{id}` and don't need to know it's a bot.
 *
 * In 0.0.25 only the status (`online`, `idle`, `dnd`, `invisible`) from the `IDENTIFY`'s
 * `presence` and the op 3; Discord's `offline` is `invisible`. The activities ("Playing…",
 * "Listening to…") come after (docs/12, 11.3, decided in section 15): they're accepted and
 * ignored. Nothing goes to `users.status`: a bot says its status on every `IDENTIFY`.
 */
import { GatewayEvent } from '@klang/protocol';
import { presenceKey, presenceSessionsKey, type PresenceStatus } from '@klang/shared';

import { valkey } from './valkey.js';

/** The people's gateway's: renewed with each heartbeat (every 41 s). */
const PRESENCE_TTL_SECONDS = 120;

/** Discord's statuses as Klang's chosen ones. */
export function presenceStatusOf(status: string | undefined): PresenceStatus {
  switch (status) {
    case 'idle':
    case 'dnd':
    case 'invisible':
      return status;
    case 'offline':
      return 'invisible';
    default:
      return 'online';
  }
}

function publicStatusOf(status: PresenceStatus): PresenceStatus {
  return status === 'invisible' ? 'offline' : status;
}

/**
 * Adds a session to the bot's presence. Returns whether what the others see changed (it wasn't
 * there, or its public status was another): a `RESUME` changes nothing, and announcing it again
 * to every server on each one was an event for every member there (docs/09, the 0.0.25 review).
 */
export async function addPresence(
  botId: bigint,
  sessionId: string,
  status: PresenceStatus,
): Promise<boolean> {
  const id = botId.toString();
  const results = await valkey
    .multi()
    .hget(presenceKey(id), 'status')
    .sadd(presenceSessionsKey(id), sessionId)
    .expire(presenceSessionsKey(id), PRESENCE_TTL_SECONDS)
    .hset(presenceKey(id), 'status', status, 'since', Date.now().toString())
    .expire(presenceKey(id), PRESENCE_TTL_SECONDS)
    .exec();
  const before = results?.[0]?.[1];
  return (
    typeof before !== 'string' ||
    publicStatusOf(before as PresenceStatus) !== publicStatusOf(status)
  );
}

export async function refreshPresence(botId: bigint, status: PresenceStatus): Promise<void> {
  const id = botId.toString();
  await valkey
    .multi()
    .hset(presenceKey(id), 'status', status, 'since', Date.now().toString())
    .expire(presenceKey(id), PRESENCE_TTL_SECONDS)
    .expire(presenceSessionsKey(id), PRESENCE_TTL_SECONDS)
    .exec();
}

/** Takes the session out and says whether it was the bot's last one (then it goes offline). */
export async function removePresence(botId: bigint, sessionId: string): Promise<boolean> {
  const id = botId.toString();
  const results = await valkey
    .multi()
    .srem(presenceSessionsKey(id), sessionId)
    .scard(presenceSessionsKey(id))
    .exec();
  const remaining = results?.[1]?.[1];
  if (typeof remaining === 'number' && remaining > 0) return false;
  await valkey.multi().del(presenceKey(id)).del(presenceSessionsKey(id)).exec();
  return true;
}

/**
 * Tells each of its servers (and DMs) that the bot came in, changed status or left, with
 * `guildIds` naming only that one, as the people's gateway does. One round trip.
 */
export async function announcePresence(
  botId: bigint,
  guildIds: readonly string[],
  status: PresenceStatus,
): Promise<void> {
  if (guildIds.length === 0) return;
  const pipeline = valkey.pipeline();
  for (const guildId of guildIds) {
    pipeline.publish(
      `guild:${guildId}`,
      JSON.stringify({
        event: GatewayEvent.PRESENCE_UPDATE,
        data: {
          userId: botId.toString(),
          status: publicStatusOf(status),
          guildIds: [guildId],
          activity: null,
        },
      }),
    );
  }
  await pipeline.exec();
}
