/**
 * Saved messages (docs/02, `saved_messages`; Klang 0.0.19): "Save message" in its
 * menu and the list of yours behind the star in the header. Only whoever saves them sees them.
 */
import { z } from 'zod';

import type { Message } from './message.js';
import { snowflakeSchema } from './user.js';

/** How many messages can be saved, on any plan: a cap against abuse. */
export const MAX_SAVED_MESSAGES = 500;

/** How many each page of the list brings. */
export const SAVED_MESSAGES_PAGE_SIZE = 25;

/**
 * The body of `PUT /users/@me/saved-messages/:messageId`: which conversation it's from. With
 * it, access is checked before reading the message, and the message has to belong to it.
 */
export const saveMessageSchema = z.strictObject({ channelId: snowflakeSchema });
export type SaveMessage = z.infer<typeof saveMessageSchema>;

/** The list's query: where to continue from (the `id` of the page's last saved one). */
export const savedMessagesQuerySchema = z.object({ before: snowflakeSchema.optional() });

/** One of your list: when you saved it (`id`, snowflake) and the message as it is now. */
export interface SavedMessage {
  readonly id: string;
  readonly message: Message;
}

/**
 * A page of the list, from the last saved to the first. It can bring fewer than
 * `SAVED_MESSAGES_PAGE_SIZE` (what's deleted or what you no longer see doesn't show up) and still
 * go on: `nextCursor` is `null` only when there's nothing left.
 */
export interface SavedMessagesPage {
  readonly saved: readonly SavedMessage[];
  readonly nextCursor: string | null;
}

/** `GET /users/@me/saved-messages/ids`: the ids of the messages you have saved. */
export interface SavedMessageIds {
  readonly ids: readonly string[];
}
