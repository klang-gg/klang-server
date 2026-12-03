/**
 * What the API publishes in `guild:{id}` and `user:{id}`, and which channel an event is about.
 *
 * Pure: the fanout of both gateways reads each event with this, once, before deciding who
 * gets it.
 */
import type { GatewayEvent } from '@klang/protocol';

/**
 * An event as the API publishes it (apps/api/src/gateway.ts): the name, its payload and, only
 * when the payload carries no channel but is about one, `visibleIn`, which doesn't reach the
 * client.
 */
export interface PublishedEvent {
  readonly event: GatewayEvent;
  readonly data: unknown;
  readonly visibleIn?: unknown;
}

/** The channel an event is filtered by (`VIEW_CHANNEL`). */
export interface EventScope {
  readonly guildId: bigint;
  readonly channelId: bigint;
}

/**
 * Reads a published event, or null if it isn't JSON. The shape isn't validated: only the API
 * publishes on these channels, and the fanout reads just the fields it needs.
 */
export function parsePublishedEvent(raw: string): PublishedEvent | null {
  try {
    return JSON.parse(raw) as PublishedEvent;
  } catch {
    return null;
  }
}

/**
 * The channel an event belongs to, if it belongs to any.
 *
 * What isn't tied to a channel —presence, member joins and leaves, server changes— is seen
 * by everyone inside, and isn't filtered.
 */
export function scopeOf(data: unknown): EventScope | null {
  if (typeof data !== 'object' || data === null) return null;

  const { guildId, channelId } = data as { guildId?: unknown; channelId?: unknown };
  if (typeof guildId !== 'string' || typeof channelId !== 'string') return null;
  if (!/^\d+$/.test(guildId) || !/^\d+$/.test(channelId)) return null;

  return { guildId: BigInt(guildId), channelId: BigInt(channelId) };
}

/**
 * The channel an event arriving on a Valkey channel is filtered by, or null if it's not
 * filtered by channel.
 *
 * What goes through a person's channel (`user:{id}`) is for them, and doesn't go through the
 * channel filter (docs/03, implementation rules). On a guild's, `visibleIn` goes **first**
 * when there is one: a thread's events (docs/03, threads) carry the thread as `channelId` and
 * its channel as `visibleIn`, so whoever sees the channel gets them and the permissions cached
 * are the channel's. The gateway needs to know nothing of threads.
 */
export function eventScopeOf(channel: string, event: PublishedEvent): EventScope | null {
  if (!channel.startsWith('guild:')) return null;
  const envelopeScope =
    event.visibleIn !== undefined
      ? scopeOf({ guildId: channel.slice('guild:'.length), channelId: event.visibleIn })
      : null;
  return envelopeScope ?? scopeOf(event.data);
}
