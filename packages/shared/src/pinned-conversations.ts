/**
 * Pinning conversations (docs/02 and docs/03, pinned conversations; 19 October 2026): a
 * DM or a group at the top of your list, like in Telegram or WhatsApp. It's stored in the
 * account (`guild_members.pinned_at`), so it applies in all your tabs and on desktop.
 *
 * Here, what the API, the gateway and the client share: the cap and how it travels.
 */
import { z } from 'zod';

import { snowflakeSchema } from './user.js';

/**
 * How many conversations a person can have pinned, on every plan. The server enforces it
 * (`CONVERSATION_PINS_LIMIT_REACHED`); the client uses it so as not to offer the eleventh.
 */
export const PINNED_CONVERSATIONS_LIMIT = 10;

/**
 * A pinned conversation, in the `READY` and in the response of `PUT …/pin`: its guild (the
 * DM's or the group's) and since when, in ISO.
 */
export const pinnedConversationSchema = z.object({
  guildId: snowflakeSchema,
  pinnedAt: z.string(),
});
export type PinnedConversation = z.infer<typeof pinnedConversationSchema>;
