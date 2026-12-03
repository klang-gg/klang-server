/**
 * A channel's pinned messages in the bots' shape (Klang 0.0.27, U12; docs/12, 12.9, "El bloque 6"):
 * Discord's paginated `GET /channels/{id}/messages/pins` (`before` an instant, `limit` 1-50,
 * `{ items: [{ pinned_at, message }], has_more }`) over Klang's list, which is never longer than 50
 * (`PINS_MAX_PER_CHANNEL`), so it's read whole and cut here.
 */
import { PINS_MAX_PER_CHANNEL } from '@klang/shared';
import type { APIMessage } from 'discord-api-types/v10';
import { z } from 'zod';

/** Discord's page size: 50 by default and at most. */
export const PINS_PAGE_MAX_SIZE = 50;

/** `GET /channels/{id}/messages/pins`: before an ISO 8601 instant, up to 50. */
export const listPinsQuerySchema = z.object({
  before: z.iso.datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(PINS_PAGE_MAX_SIZE).default(PINS_PAGE_MAX_SIZE),
});
export type ListPinsQuery = z.output<typeof listPinsQuerySchema>;

/**
 * One page of pins, from the last pinned to the first: the ones pinned strictly before `before`
 * (all, without it), `limit` of them, and whether there are more. `pinned` comes in Klang's order
 * (newest pin first); a message without `pinnedAt` isn't a pin and is skipped.
 */
export function pinsPage<T extends { readonly pinnedAt: string | null }>(
  pinned: readonly T[],
  query: ListPinsQuery,
): { readonly items: T[]; readonly hasMore: boolean } {
  const before = query.before === undefined ? null : Date.parse(query.before);
  const candidates = pinned
    .filter((message) => message.pinnedAt !== null)
    .filter((message) => before === null || Date.parse(message.pinnedAt ?? '') < before)
    .slice(0, PINS_MAX_PER_CHANNEL);
  return {
    items: candidates.slice(0, query.limit),
    hasMore: candidates.length > query.limit,
  };
}

/** A pin as Discord's new list carries it. */
export interface ApiMessagePin {
  readonly pinned_at: string;
  readonly message: APIMessage;
}

/** The page's body: `{ items, has_more }`. */
export function toApiPinsPage(
  items: readonly ApiMessagePin[],
  hasMore: boolean,
): { items: ApiMessagePin[]; has_more: boolean } {
  return { items: [...items], has_more: hasMore };
}
