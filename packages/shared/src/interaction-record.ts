/**
 * An interaction in Valkey (Klang 0.0.26, U3; docs/02, "Las interacciones"; docs/12, 12.4): what
 * `POST /api/v1/interactions` writes and what the rest of the path reads (the HTTP delivery, U5;
 * the callback, `@original`, the follow-ups and the timeout, U6). Server-only: it hashes with
 * `node:crypto`.
 *
 * - `interaction:{id}` → the record (`InteractionRecord`, JSON), for 15 minutes
 *   (`INTERACTION_TTL_SECONDS`): the interaction's token only works that long.
 * - `interaction-token:{tokenHash}` → the interaction's id, for the same 15 minutes: the webhook
 *   routes of an application (`/webhooks/{app}/{token}…`) carry the token and not the id.
 *
 * The token itself is never stored: only its SHA-256 (hex). It's random (72 bytes, base64url: 96
 * characters), goes to the bot once inside the interaction, and the web never sees it. Its length
 * is what tells it apart from an incoming webhook's token (64 characters) on the shared
 * `/webhooks/{id}/{token}` routes (U6), without asking Valkey or Postgres.
 *
 * What the answer adds (U6, apps/api/src/interaction-responses.ts), with the same lifetime:
 *
 * - `interaction-ack:{id}` → who won: the callback (`{ "s": "answered", … }`) or the timeout
 *   (`{ "s": "timeout" }`), written with `NX` so only one of them does;
 * - `interaction-original:{id}` → the answer's message (`@original`): `{ "id", "ephemeral" }`,
 *   `{ "pending": true }` while it's being written, or `{ "deleted": true }`;
 * - `ephemeral-message:{messageId}` → an ephemeral message (it isn't stored in `messages`);
 * - `interactions:deadlines` → a sorted set of what the timeout sweep looks at.
 */
import { createHash, randomBytes } from 'node:crypto';

import { z } from 'zod';

import { COMPONENT_LIMITS, customIdSchema, SELECT_COMPONENT_TYPES } from './components.js';
import { languageSchema } from './languages.js';
import { MODAL_LIMITS, modalComponentSchema, submittedModalFieldSchema } from './modals.js';
import { snowflakeSchema } from './user.js';

/** The record of an interaction. */
export function interactionKey(id: string | bigint): string {
  return `interaction:${id.toString()}`;
}

/** Its token's hash → its id. */
export function interactionTokenKey(tokenHash: string): string {
  return `interaction-token:${tokenHash}`;
}

/**
 * Valkey's pubsub channel where every change to the commands someone can use is announced to the
 * APIs (their command catalogue, apps/api/src/command-catalogue.ts): `{ "guildId": "<id>" }` (a
 * server's own commands, its permissions, a bot installed or removed) or
 * `{ "applicationId": "<id>" }` (an application's global commands, or the application suspended,
 * reactivated or deleted). Internal ids. The web hears `APPLICATION_COMMANDS_UPDATE` instead.
 */
export const COMMANDS_INVALIDATION_CHANNEL = 'commands:invalidate';

/** How many random bytes an interaction token has: 96 base64url characters. */
const INTERACTION_TOKEN_BYTES = 72;

export function generateInteractionToken(): string {
  return randomBytes(INTERACTION_TOKEN_BYTES).toString('base64url');
}

/**
 * Whether a string has an interaction token's shape: 96 base64url characters. An incoming
 * webhook's has 64 (`looksLikeWebhookToken`), so the shared routes tell them apart by this alone.
 */
export function looksLikeInteractionToken(value: string): boolean {
  return /^[A-Za-z0-9_-]{96}$/.test(value);
}

/** SHA-256 of the whole token, in hex: what's stored and compared (in constant time, U6). */
export function hashInteractionToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * What every record has, whatever started it. `v` is the shape's version: 1 (0.0.26) or 2
 * (0.0.27, which adds types 3 and 5). A command or an autocomplete is still written with `v: 1`,
 * so a 0.0.26 API reads it during the switch (docs/02, "Convivencia"); types 3 and 5 with `v: 2`,
 * which a 0.0.26 API doesn't read (it never creates them).
 */
const recordBase = {
  id: snowflakeSchema,
  applicationId: snowflakeSchema,
  /** The server or, in the DM with the bot, the DM's guild. */
  guildId: snowflakeSchema,
  guildType: z.enum(['server', 'dm']),
  /** Where it was used (a thread's own id, in a thread). */
  channelId: snowflakeSchema,
  /** Who used it. */
  userId: snowflakeSchema,
  /** The tab's nonce (`createInteractionSchema`), for the events to that person. */
  nonce: z.string().max(64).nullable(),
  /** `hashInteractionToken(token)`. */
  tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
  /** How it went to the bot: its gateway, or its interactions URL (U5). */
  delivery: z.enum(['gateway', 'http']),
  /** The callback came (U6 sets it; a second one is `40060`). */
  answered: z.boolean(),
  /** The message of the answer (`@original`), once there is one (U6). */
  originalMessageId: snowflakeSchema.nullable(),
  /** When it was created (ms) and until when the bot can answer (`+ 3 s`, the timeout of U6). */
  createdAt: z.number(),
  deadline: z.number(),
  /**
   * The person's language (U6): the autocomplete suggestions' `name_localizations` are read in
   * it. Optional: without it, the plain `name`.
   */
  language: languageSchema.optional(),
};

/** A command (2) or an autocomplete (4): the 0.0.26 record, `v: 1` (or 2). */
export const commandInteractionRecordSchema = z.object({
  v: z.literal([1, 2]),
  ...recordBase,
  /** Discord's interaction type: 2, a command; 4, autocomplete. */
  type: z.literal([2, 4]),
  commandId: snowflakeSchema,
  /** `CommandType`: 1 slash, 2 user, 3 message. */
  commandType: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  /** As typed, with its group and subcommand (`config set`): `interaction_metadata.name`. */
  commandName: z.string(),
  /** USER and MESSAGE commands: the person or the message. */
  targetId: snowflakeSchema.nullable(),
});
export type CommandInteractionRecord = z.infer<typeof commandInteractionRecordSchema>;

/**
 * A component pressed or chosen (3, `MESSAGE_COMPONENT`, Klang 0.0.27): the message it belongs to
 * (or the ephemeral one, `ephemeral: true`), the component's `customId` and type, and for a
 * select the values chosen (option values, or internal ids). All of it already checked against
 * the message (U3).
 */
export const componentInteractionRecordSchema = z.object({
  v: z.literal(2),
  ...recordBase,
  type: z.literal(3),
  messageId: snowflakeSchema,
  ephemeral: z.boolean(),
  customId: customIdSchema,
  /** 2 a button; 3 and 5-8 the selects. */
  componentType: z.literal([2, ...SELECT_COMPONENT_TYPES]),
  /** A select's chosen values; a button has none. */
  values: z.array(z.string()).max(COMPONENT_LIMITS.selectValues).optional(),
});
export type ComponentInteractionRecord = z.infer<typeof componentInteractionRecordSchema>;

/**
 * A modal sent (5, `MODAL_SUBMIT`, Klang 0.0.27): the modal's `customId`, the interaction that
 * opened it (`modalInteractionId`, whose `interaction-modal:{id}` it was checked against), the
 * message of the component that opened it if it was one (`messageId`), and what was written and
 * chosen (internal ids).
 */
export const modalSubmitInteractionRecordSchema = z.object({
  v: z.literal(2),
  ...recordBase,
  type: z.literal(5),
  modalInteractionId: snowflakeSchema,
  messageId: snowflakeSchema.nullable(),
  customId: customIdSchema,
  fields: z.array(submittedModalFieldSchema).max(MODAL_LIMITS.components),
});
export type ModalSubmitInteractionRecord = z.infer<typeof modalSubmitInteractionRecordSchema>;

/** `interaction:{id}`: any of the three. A 0.0.26 record (`v: 1`, types 2 and 4) still parses. */
export const interactionRecordSchema = z.discriminatedUnion('type', [
  commandInteractionRecordSchema,
  componentInteractionRecordSchema,
  modalSubmitInteractionRecordSchema,
]);
export type InteractionRecord = z.infer<typeof interactionRecordSchema>;

/** Whether a record is a command's or an autocomplete's (types 2 and 4). */
export function isCommandRecord(record: InteractionRecord): record is CommandInteractionRecord {
  return record.type === 2 || record.type === 4;
}

/** A stored record, or `null` if it isn't one (another shape, a broken value). */
export function parseInteractionRecord(raw: string | null): InteractionRecord | null {
  if (raw === null) return null;
  try {
    const parsed = interactionRecordSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// --- The answer (U6) --------------------------------------------------------------------------

/** Who won between the callback and the timeout (`SET NX`). */
export function interactionAckKey(id: string | bigint): string {
  return `interaction-ack:${id.toString()}`;
}

/** The answer's message (`@original`) of an interaction. */
export function interactionOriginalKey(id: string | bigint): string {
  return `interaction-original:${id.toString()}`;
}

/** An ephemeral message, by its id: it lives here and nowhere else. */
export function ephemeralMessageKey(messageId: string | bigint): string {
  return `ephemeral-message:${messageId.toString()}`;
}

/**
 * The sorted set the timeout sweep reads (the score: when, in ms): `t:{id}`, the 3 seconds to
 * answer a command (an autocomplete runs out silently and isn't here), and `d:{id}`, the 15
 * minutes a "thinking…" has to become a message.
 */
export const INTERACTION_DEADLINES_KEY = 'interactions:deadlines';

/** `t:{id}`: the 3 seconds to answer. */
export function answerDeadlineMember(id: string | bigint): string {
  return `t:${id.toString()}`;
}

/** `d:{id}`: the 15 minutes of a deferred answer. */
export function deferredDeadlineMember(id: string | bigint): string {
  return `d:${id.toString()}`;
}

/**
 * `interaction-ack:{id}`: the callback won (with its type, and for a "thinking…" whether the
 * message will be ephemeral), or the timeout did, or the interactions URL failed (U5).
 */
export const interactionAckSchema = z.discriminatedUnion('s', [
  z.object({
    s: z.literal('answered'),
    /**
     * Discord's callback type: 4, a message; 5, "thinking…"; 8, autocomplete suggestions; and
     * from 0.0.27, 6 (deferred update of the component's message), 7 (update it) and 9 (a modal).
     * `ephemeral` only means something for 4 and 5 (`false` in the others).
     */
    type: z.literal([4, 5, 6, 7, 8, 9]),
    ephemeral: z.boolean(),
  }),
  z.object({ s: z.literal('timeout') }),
  z.object({ s: z.literal('failed') }),
]);
export type InteractionAck = z.infer<typeof interactionAckSchema>;

/** `interaction-original:{id}`: the answer's message, while it's written, or deleted. */
export const interactionOriginalSchema = z.union([
  z.object({ id: snowflakeSchema, ephemeral: z.boolean() }),
  z.object({ pending: z.literal(true) }),
  z.object({ deleted: z.literal(true) }),
]);
export type InteractionOriginal = z.infer<typeof interactionOriginalSchema>;

/** A stored JSON value read with one of the schemas above, or `null`. */
export function parseStored<S extends z.ZodType>(
  schema: S,
  raw: string | null,
): z.output<S> | null {
  if (raw === null) return null;
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// --- Modals (Klang 0.0.27) ----------------------------------------------------------------------

/**
 * `interaction-modal:{id}`: the modal a bot opened with the callback 9 to the interaction `{id}`
 * (a command or a component), for what's left of its 15 minutes. `MODAL_SUBMIT` is checked
 * against it (its fields, their limits, the options) and deletes it (`GETDEL`): a modal is sent
 * once (U3).
 */
export function interactionModalKey(id: string | bigint): string {
  return `interaction-modal:${id.toString()}`;
}

/**
 * The stored modal: who it's for (`userId`: only that person can send it), whose it is
 * (`applicationId`), and the modal as `modalSchema` checked it (internal ids, the older form
 * already turned into labels, every component with its `id`).
 */
export const interactionModalSchema = z.object({
  v: z.literal(1),
  applicationId: snowflakeSchema,
  userId: snowflakeSchema,
  customId: customIdSchema,
  title: z.string(),
  components: z.array(modalComponentSchema),
});
export type InteractionModal = z.infer<typeof interactionModalSchema>;
