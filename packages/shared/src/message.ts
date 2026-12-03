/**
 * Messages and relationships, shared by client and server.
 * The limits come from `docs/02-modelo-de-datos.md` and `docs/00-alcance.md`.
 */
import { z } from 'zod';

import { automodAlertSchema } from './automod.js';
import { messageCallSchema } from './calls.js';
import { interactionMetadataSchema } from './commands.js';
import { messageComponentsSchema } from './components.js';
import { parseReactionEmoji } from './emojis.js';
import { embedSchema } from './links.js';
import { createPollSchema, pollEndSummarySchema, pollSchema } from './polls.js';
import { messageWebhookSchema, richEmbedSchema } from './rich-embeds.js';
import { rolePanelSchema } from './role-panels.js';
import { messageStickerSchema } from './stickers.js';
import { messageThreadSchema } from './threads.js';
import { ticketEventSchema, ticketPanelSchema, messageTicketSchema } from './tickets.js';
import { publicUserSchema, snowflakeSchema } from './user.js';

export const MESSAGE_MAX_LENGTH = 4000;

/** How many messages a page returns at most. Every list has a LIMIT. */
export const MESSAGE_PAGE_SIZE = 50;
export const MESSAGE_PAGE_MAX_SIZE = 100;

/** How many pinned messages a channel allows, like in Discord (docs/02, pins). */
export const PINS_MAX_PER_CHANNEL = 50;

/** Maximum members of a DM group, counting the owner. */
export const GROUP_MAX_MEMBERS = 10;

/**
 * `automod_alert` (October 2026): the AutoMod alert in a server's alerts channel, with
 * `automod` (docs/02, AutoMod). `role_panel` (October 2026): a role panel with its
 * buttons, with `rolePanel` (docs/02, role panels). `ticket_panel` and `ticket_event`
 * (October 2026): the tickets panel, with `ticketPanel`, and each ticket's lines, with
 * `ticketEvent` (and the `opened` one, the welcome, with `ticket`; docs/02, tickets).
 */
export const messageTypeSchema = z.enum([
  'default',
  'reply',
  'member_join',
  'call_started',
  'pin',
  'automod_alert',
  'role_panel',
  'ticket_panel',
  'ticket_event',
  /**
   * Someone opened a standalone thread (Klang 0.0.24, docs/02, threads): the notice in the
   * channel, with `replyToId` = the thread. A thread born from a message leaves none.
   */
  'thread_created',
  /**
   * A poll ended (Klang 0.0.24, docs/02, polls): the notice in its channel (or thread), on
   * behalf of whoever created it, with `replyToId` = the poll and `pollEnd` = its result.
   */
  'poll_result',
  /**
   * A bot's answer to a slash command (Klang 0.0.26, docs/02, `application_commands`): its
   * author is the bot, with `applicationId` and `interactionMetadata` ("Ana used /dado").
   * Discord's 20.
   */
  'chat_input_command',
  /** The same for a user or message command (right click › Apps). Discord's 23. */
  'context_menu_command',
]);

export const attachmentSchema = z.object({
  id: snowflakeSchema,
  filename: z.string(),
  contentType: z.string(),
  sizeBytes: z.number().int(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  durationMs: z.number().int().nullable(),
  url: z.string(),
  placeholder: z.string().nullable(),
  /**
   * The alternative text (Klang 0.0.28, `attachments.description`; Discord's `description`): bots
   * and webhooks set it, and the web uses it as `alt`. Up to `ATTACHMENT_DESCRIPTION_MAX_LENGTH`.
   * Optional: an API from before 0.0.28 doesn't send it, and then there's none.
   */
  description: z.string().nullable().optional(),
});

/** The most an attachment's alternative text can be, as Discord's (`attachments.description`). */
export const ATTACHMENT_DESCRIPTION_MAX_LENGTH = 1024;
export const attachmentDescriptionSchema = z.string().max(ATTACHMENT_DESCRIPTION_MAX_LENGTH);

/** Aggregated on read; no counters are stored (docs/02). */
export const reactionSummarySchema = z.object({
  emoji: z.string(),
  count: z.number().int().positive(),
  me: z.boolean(),
});

export const messageSchema = z.object({
  id: snowflakeSchema,
  channelId: snowflakeSchema,
  guildId: snowflakeSchema,
  /** NULL if the author was deleted: the message stays and is painted as "Deleted user". */
  author: publicUserSchema.nullable(),
  type: messageTypeSchema,
  content: z.string(),
  replyToId: snowflakeSchema.nullable(),
  mentionsEveryone: z.boolean(),
  mentionUserIds: z.array(snowflakeSchema),
  mentionRoleIds: z.array(snowflakeSchema),
  flags: z.number().int(),
  attachments: z.array(attachmentSchema),
  reactions: z.array(reactionSummarySchema),
  /**
   * Its links' previews (docs/02). `null` while they haven't been computed: they're computed
   * after sending it, without making it wait, and arrive with a `MESSAGE_UPDATE`. With `[]`,
   * it was checked and there are none.
   */
  embeds: z.array(embedSchema).nullable(),
  editedAt: z.string().nullable(),
  /**
   * When it was deleted, or null if it's still alive.
   *
   * The message doesn't disappear from the conversation: it leaves a tombstone. Removing it
   * completely throws off what's around it —a reply is left quoting nothing— and makes
   * whoever was reading it doubt whether it ever existed.
   */
  deletedAt: z.string().nullable(),
  /** It comes from the snowflake itself; it's sent already computed so each client doesn't repeat it. */
  createdAt: z.string(),
  /** Only in `call_started` ones: when the call ended and who joined (calls.ts). */
  call: messageCallSchema.nullable(),
  /** When it was pinned, or null if it isn't pinned (docs/02, pins). */
  pinnedAt: z.string().nullable(),
  /** Only in `automod_alert` ones: which rule fired, where and what matched (docs/02, AutoMod). */
  automod: automodAlertSchema.nullable(),
  /**
   * Only in `member_join` ones: which welcome phrase it got (bienvenida.ts), which each
   * person reads in their language. Optional: an older API doesn't send it.
   */
  welcome: z.int().nullable().optional(),
  /**
   * The poll, if the message is one (docs/02, polls), as seen by the reader (`me`).
   * Optional: an older API doesn't send it.
   */
  poll: pollSchema.nullable().optional(),
  /**
   * Only in `role_panel` ones: the panel with its buttons (docs/02, role panels), the
   * same for everyone. Which button is yours comes from your roles. Optional: an older API
   * doesn't send it.
   */
  rolePanel: rolePanelSchema.nullable().optional(),
  /**
   * Only in `ticket_panel` ones: the tickets panel with its buttons and its questions
   * (docs/02, tickets), the same for everyone. Optional: an older API doesn't send it.
   */
  ticketPanel: ticketPanelSchema.nullable().optional(),
  /** Only in `ticket_event` ones: what happened in the ticket and, if any, to whom (docs/02, tickets). */
  ticketEvent: ticketEventSchema.nullable().optional(),
  /**
   * Only in the `opened` `ticket_event` (the welcome): the ticket as it is now, which is sent
   * again with a `MESSAGE_UPDATE` on every action.
   */
  ticket: messageTicketSchema.nullable().optional(),
  /**
   * The sticker, if it has one (docs/02, server stickers), as it is now: the API fills
   * it in when reading. Only messages with a sticker have it (the field doesn't travel in the
   * others); `null` means it was deleted (or its server), and the "Sticker deleted" gap is
   * painted. Optional: an older API doesn't send it.
   */
  sticker: messageStickerSchema.nullable().optional(),
  /**
   * Only in messages an incoming webhook published (docs/02, incoming webhooks): the name and
   * avatar it was published with, and the webhook's id. `author` is `null` in them, and the
   * client paints this with the webhook label. Optional: an older API doesn't send it.
   */
  webhook: messageWebhookSchema.optional(),
  /**
   * The rich embeds a webhook's service wrote (docs/02, `RichEmbed`), apart from `embeds`
   * (the link previews Klang computes): `SUPPRESS_EMBEDS` doesn't remove them. Only in the
   * messages that carry them; optional: an older API doesn't send it.
   */
  richEmbeds: z.array(richEmbedSchema).optional(),
  /**
   * Only on messages with `HAS_THREAD` (docs/02, threads): their thread, for the “N replies ·
   * X ago” under them. Optional: an older API doesn't send it.
   */
  thread: messageThreadSchema.optional(),
  /**
   * Only on live `poll_result` notices (docs/02, polls): what the poll that ended asked and
   * who won, kept in the notice itself, so it still reads after the poll is deleted.
   * Optional: an older API (0.0.23) doesn't send it.
   */
  pollEnd: pollEndSummarySchema.optional(),
  /**
   * Only in a bot's answers to an interaction (Klang 0.0.26): the application that answered
   * (`messages.application_id`) and what was used, by whom (`messages.interaction_metadata`).
   * Also in the ephemeral ones, which carry `MessageFlag.EPHEMERAL` and aren't stored (docs/03,
   * `EPHEMERAL_MESSAGE_CREATE`). Optional: an older API doesn't send them.
   */
  applicationId: snowflakeSchema.optional(),
  interactionMetadata: interactionMetadataSchema.optional(),
  /**
   * A bot's components (Klang 0.0.27, docs/02, "Componentes de mensajes"): buttons and selects in
   * action rows (v1), or the whole message built from them with `MessageFlag.IS_COMPONENTS_V2`
   * (v2: no `content` nor embeds). Internal ids; a file is `{ attachmentId }`, one of
   * `attachments`; an external image carries `proxyUrl` (the image proxy). Only on the live
   * messages that have them, ephemeral ones included: the field doesn't travel in the others.
   * Optional: an older API doesn't send it.
   */
  components: messageComponentsSchema.optional(),
  /**
   * It only travels back to the author. It's what lets them reconcile the message they
   * already painted in grey with the one the server confirms, without duplicating it.
   */
  nonce: z.string().nullable().optional(),
});

/**
 * Distinct emojis a message can have, like Discord (docs/02, reactions). Whoever adds one
 * that's already there doesn't count against it.
 */
export const MAX_REACTION_EMOJIS = 20;

/**
 * A reaction: **one** Unicode emoji (with its skin tone or its sequence, if it has one),
 * or a server's custom emoji as `name:id` or `a:name:id` (docs/02, server emojis).
 * Whether that custom emoji can be used is decided by the API.
 *
 * Any text of up to 64 characters used to be valid, and a reaction is something painted
 * under someone else's message: it was a way to write sentences to anyone on their messages.
 */
export const reactionEmojiSchema = z
  .string()
  .min(1)
  .max(64)
  .refine((text) => parseReactionEmoji(text) !== null, {
    message: 'A reaction is a single emoji.',
  });

/** Who reacted: 25 per page unless asked otherwise, and 100 at most (same as Discord). */
export const REACTORS_PAGE_SIZE = 25;
export const REACTORS_PAGE_MAX_SIZE = 100;

/**
 * The page of who reacted with an emoji (`GET …/reactions/:emoji`), with the same params as
 * Discord: by person id and with a cursor (`after`), never OFFSET.
 */
export const listReactorsSchema = z.object({
  after: snowflakeSchema.optional(),
  limit: z.coerce.number().int().min(1).max(REACTORS_PAGE_MAX_SIZE).default(REACTORS_PAGE_SIZE),
});

/**
 * Someone who reacted: their profile and, in that server, their nickname if they have one,
 * which is how they're named there (the member list, mentions). In a DM or a group, null.
 */
export const reactorSchema = publicUserSchema.extend({
  nickname: z.string().nullable(),
});

/** `components` in a person's body (`/api/v1`): refused, never stored. */
const peopleSendNoComponents = z.never({ error: 'Only bots send components.' }).optional();

export const createMessageSchema = z.object({
  content: z.string().max(MESSAGE_MAX_LENGTH, {
    message: `A message can’t be longer than ${String(MESSAGE_MAX_LENGTH)} characters.`,
  }),
  /** The client generates it to be able to reconcile its optimistic paint. */
  nonce: z.string().min(1).max(64).optional(),
  replyToId: snowflakeSchema.optional(),
  attachmentIds: z.array(snowflakeSchema).max(10).optional(),
  /**
   * A poll (docs/02, polls). With it, the message goes without text or attachments:
   * the question is the poll.
   */
  poll: createPollSchema.optional(),
  /**
   * A sticker of a server you're in (docs/02, server stickers): one per message, like
   * in Discord. It can go with text and attachments, but not with a poll.
   */
  stickerId: snowflakeSchema.optional(),
  /**
   * Components are a bot's (Klang 0.0.27, docs/02, "Componentes de mensajes"): only bots and an
   * application's webhooks send them, through `/api/v10`. Here, a 400 rather than silence.
   */
  components: peopleSendNoComponents,
});

export const createAttachmentSchema = z.object({
  filename: z.string().min(1).max(200),
  contentType: z.string().min(1).max(120),
  sizeBytes: z.number().int().positive(),
  /**
   * The dimensions of an image or a video, the ones the browser reads before uploading it.
   * They're only used to reserve its space in the conversation (so nothing jumps on
   * loading): if someone lies, the only thing they spoil is how their own attachment looks.
   */
  width: z.number().int().positive().max(20_000).optional(),
  height: z.number().int().positive().max(20_000).optional(),
});

export const editMessageSchema = z.object({
  content: z.string().max(MESSAGE_MAX_LENGTH),
  components: peopleSendNoComponents,
});

export const listMessagesSchema = z
  .object({
    /** Cursor: the ones before this id are returned. Never OFFSET. */
    before: snowflakeSchema.optional(),
    /** The ones after this id: to come back to the present after jumping to an old one. */
    after: snowflakeSchema.optional(),
    /** The ones around this id, itself included: to jump to a message. */
    around: snowflakeSchema.optional(),
    limit: z.coerce.number().int().min(1).max(MESSAGE_PAGE_MAX_SIZE).default(MESSAGE_PAGE_SIZE),
  })
  .refine(
    (query) =>
      [query.before, query.after, query.around].filter((cursor) => cursor !== undefined).length <=
      1,
    { message: 'Only one cursor at a time: before, after or around.' },
  );

export const relationshipTypeSchema = z.enum([
  'pending_outgoing',
  'pending_incoming',
  'friend',
  'blocked',
]);

export const relationshipSchema = z.object({
  user: publicUserSchema,
  type: relationshipTypeSchema,
  createdAt: z.string(),
});

export const createRelationshipSchema = z.object({
  username: z.string().min(1).max(32),
});

export const updateRelationshipSchema = z.object({
  type: z.enum(['friend', 'blocked']),
});

export const createPrivateChannelSchema = z.object({
  recipientIds: z
    .array(snowflakeSchema)
    .min(1)
    .max(GROUP_MAX_MEMBERS - 1),
  name: z.string().trim().min(1).max(100).optional(),
});

/** Rename a group, or remove its name with null. */
export const updateGroupSchema = z.object({
  name: z.string().trim().min(1).max(100).nullable(),
});

export type Message = z.infer<typeof messageSchema>;
export type Attachment = z.infer<typeof attachmentSchema>;
export type ReactionSummary = z.infer<typeof reactionSummarySchema>;
export type Reactor = z.infer<typeof reactorSchema>;
export type Relationship = z.infer<typeof relationshipSchema>;
export type RelationshipType = z.infer<typeof relationshipTypeSchema>;
export type CreateMessageInput = z.infer<typeof createMessageSchema>;

/** How many channels can be marked read in a single request (`PUT /users/@me/read-states`). */
export const MAX_READ_STATES_AT_ONCE = 100;

/** A channel read up to a message. */
export const channelReadSchema = z.object({
  channelId: snowflakeSchema,
  messageId: snowflakeSchema,
});
export type ChannelRead = z.infer<typeof channelReadSchema>;

/**
 * Mark several channels read at once (a server, a category): `PUT /users/@me/read-states`.
 * One channel, once.
 */
export const markReadSchema = z.object({
  readStates: z
    .array(channelReadSchema)
    .min(1)
    .max(MAX_READ_STATES_AT_ONCE)
    .refine((reads) => new Set(reads.map((l) => l.channelId)).size === reads.length, {
      message: 'A channel cannot appear twice.',
    }),
});
export type MarkRead = z.infer<typeof markReadSchema>;
