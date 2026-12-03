/**
 * A bot's answer to an interaction (Klang 0.0.26, U6; docs/12, 6.4 and 12.4; docs/03, commands
 * and interactions; docs/01, the interaction's path): the callback, the application's webhook
 * routes with the interaction's token (`@original` and the follow-ups), the ephemeral messages,
 * the 3-second timeout and the autocomplete suggestions. From 0.0.27 (U3), also the answers of a
 * component (3) and of a modal sent (5): updating the component's message (6, 7) and opening a
 * modal (9).
 *
 * **Who answered first.** The callback and the timeout race for `interaction-ack:{id}` with `SET
 * NX`: whichever writes it wins, so a person never gets both a message and "the app didn't
 * respond", and a second callback is Discord's `40060`. One that comes after the 3 seconds
 * claims the timeout itself (and tells the person) before answering `10062`, as Discord does.
 *
 * **The timeout** (`scheduleInteractionTimeouts`): every interaction but an autocomplete goes into
 * a sorted set (`interactions:deadlines`, by its deadline) in the same `MULTI` that stores it, and
 * every 500 ms one API (whichever takes the lock) pops what's due and claims each one. Why not a
 * `setTimeout` in the API that created it: that one dies with its process (a deploy, a crash),
 * and the person is left with "sending…" forever; the set is in Valkey, and if the API that
 * holds the lock dies, another takes it within half a second. A "thinking…" gets a second
 * deadline, `d:{id}`, at the 15 minutes: if no message came by then, the person is told too.
 *
 * **Ephemeral messages** are never written to `messages`: they live in Valkey for what's left of
 * the interaction's 15 minutes (`ephemeral-message:{id}`), so the bot can edit or delete them,
 * and travel only to the person who used the command (`EPHEMERAL_MESSAGE_*` on `user:{id}`).
 * Their files (0.0.28) have no rows: they go when they're due (ephemeral-files.ts).
 *
 * **The non-ephemeral ones** go through the domain message service (`sendInteractionMessageAs`):
 * the same path as any message (Postgres, `MESSAGE_CREATE`, unreads, notifications, previews)
 * and AutoMod, as for any of the bot's messages. As in Discord, an answer needs the bot to see
 * the channel, not `SEND_MESSAGES`, and spends neither slowmode nor the channel's bucket.
 */
import { timingSafeEqual } from 'node:crypto';

import {
  ApiJsonError,
  EMPTY_MESSAGE_RESPONSE,
  apiError,
  compatId,
  localizeChoices,
  parseInteractionCallback,
  toApiCallbackResponse,
  type InteractionMessageInput,
  type MessageInput,
} from '@klang/bot-api';
import { schema, inArray } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  INTERACTION_TTL_SECONDS,
  MessageFlag,
  fromAnyId,
  generate,
  isComponentsV2,
  resolveEmbedAttachments,
  type Message,
  type RichEmbed,
  type StoredComponent,
  type StoredInteractionMetadata,
} from '@klang/shared';
import {
  INTERACTION_DEADLINES_KEY,
  answerDeadlineMember,
  deferredDeadlineMember,
  ephemeralMessageKey,
  hashInteractionToken,
  interactionAckKey,
  interactionAckSchema,
  interactionKey,
  interactionModalKey,
  interactionOriginalKey,
  interactionOriginalSchema,
  interactionTokenKey,
  isCommandRecord,
  looksLikeInteractionToken,
  parseInteractionRecord,
  parseStored,
  type InteractionAck,
  type InteractionModal,
  type InteractionRecord,
} from '@klang/shared/server-only';
import type { APIMessage } from 'discord-api-types/v10';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';

import type { NewAttachment, NewAttachments } from './attachments.js';
import { editedMessage } from './bot-rest/message-edits.js';
import { toBotMessage } from './bot-rest/messages.js';
import { BotApiResponseError } from './bot-rest/plugin.js';
import { commandCatalogue } from './command-catalogue.js';
import { db } from './db.js';
import { resolveAuthorEmojis } from './emojis.js';
import {
  GRACE_MS,
  dropEphemeralFiles,
  ephemeralAttachment,
  keepEphemeralFiles,
} from './ephemeral-files.js';
import { ApiError } from './errors.js';
import { publishToUser } from './gateway.js';
import { proxiedComponents, proxiedRichEmbed } from './image-proxy.js';
import { logger } from './logger.js';
import {
  messageForEvent,
  requireMessage,
  type AttachmentChanges,
  type MessageInteraction,
} from './messages.js';
import { createdAtOf, toPublicUser } from './serializers.js';
import type { BotActor, ServiceContext } from './services/actor.js';
import {
  deleteMessageAs,
  editInteractionMessageAs,
  sendInteractionMessageAs,
  storedComponentsFor,
  type ComponentFile,
  type EditMessageInput,
} from './services/messages.js';
import { isBlocked, accountState } from './validity.js';
import { valkey } from './valkey.js';

// --- Discord's answers ----------------------------------------------------------------------

/** `10062`: the interaction doesn't exist, its token is wrong, or its 3 seconds are over. */
export const UNKNOWN_INTERACTION = apiError(
  404,
  ApiJsonError.UNKNOWN_INTERACTION,
  'Unknown interaction',
);
/** `40060`: the callback already came. */
export const ALREADY_ACKNOWLEDGED = apiError(
  400,
  ApiJsonError.ALREADY_ACKNOWLEDGED,
  'Interaction has already been acknowledged.',
);
/** `10015`: the webhook routes with a token that isn't (or no longer is) an interaction's. */
export const UNKNOWN_WEBHOOK = apiError(404, ApiJsonError.UNKNOWN_WEBHOOK, 'Unknown Webhook');
/** `10008`: a message that isn't this interaction's (or no longer exists). */
export const UNKNOWN_MESSAGE = apiError(404, ApiJsonError.UNKNOWN_MESSAGE, 'Unknown Message');

function fail(response: typeof UNKNOWN_INTERACTION): never {
  throw new BotApiResponseError(response);
}

// --- Finding the interaction ----------------------------------------------------------------

/** The hashes compared in constant time (both are 64 hex characters). */
function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

/**
 * The interaction a callback names (`/interactions/{id}/{token}/callback`): its id (either kind)
 * and its token, checked against the record's hash. `null`: none, or the token isn't its own.
 * Any type: a command's and an autocomplete's (0.0.26), a component's and a modal's (0.0.27).
 */
export async function interactionByIdAndToken(
  rawId: string,
  token: string,
): Promise<InteractionRecord | null> {
  if (!/^\d{1,20}$/.test(rawId) || !looksLikeInteractionToken(token)) return null;
  const id = fromAnyId(BigInt(rawId));
  if (id === null) return null;
  const record = parseInteractionRecord(await valkey.get(interactionKey(id)));
  if (record === null || !sameHash(record.tokenHash, hashInteractionToken(token))) return null;
  return record;
}

/**
 * The interaction an application's webhook route names (`/webhooks/{app}/{token}…`): by its
 * token, and only if `{app}` (either kind of id) is its application. `null` otherwise. Its token
 * works the interaction's 15 minutes (`interaction-token:{hash}` expires with them).
 */
export async function interactionByToken(
  rawApplicationId: string,
  token: string,
): Promise<InteractionRecord | null> {
  if (!/^\d{1,20}$/.test(rawApplicationId) || !looksLikeInteractionToken(token)) return null;
  const applicationId = fromAnyId(BigInt(rawApplicationId));
  if (applicationId === null) return null;
  const hash = hashInteractionToken(token);
  const id = await valkey.get(interactionTokenKey(hash));
  if (id === null) return null;
  const record = parseInteractionRecord(await valkey.get(interactionKey(id)));
  if (record?.applicationId !== applicationId.toString()) return null;
  return sameHash(record.tokenHash, hash) ? record : null;
}

/**
 * The bot that answers, if its application can still answer there: not blocked by the platform,
 * and live in that server or DM (installed, not suspended nor deleted, its owner in the beta: the
 * command catalogue, from memory). `null`: as if the interaction didn't exist.
 */
export async function liveBot(
  applicationId: string,
  place: { readonly guildId: string; readonly guildType: 'server' | 'dm' },
): Promise<BotActor | null> {
  const id = BigInt(applicationId);
  const [account, catalogue] = await Promise.all([
    accountState(id),
    commandCatalogue(
      BigInt(place.guildId),
      place.guildType === 'server' ? { kind: 'server' } : { kind: 'dm', botId: id },
    ),
  ]);
  if (isBlocked(account) || !catalogue.applications.has(applicationId)) return null;
  return { kind: 'bot', userId: id, applicationId: id, account };
}

function answeringBot(record: InteractionRecord): Promise<BotActor | null> {
  return liveBot(record.applicationId, record);
}

/**
 * The services' context for an answer: no channel bucket nor slowmode (the routes spend the
 * interaction's own bucket first, docs/01).
 */
function answerContext(log: FastifyBaseLogger): ServiceContext {
  return { log, rateLimit: () => Promise.resolve(), retryAfter: () => undefined };
}

/** How long what an interaction leaves in Valkey still has to live (ms, at least 1). */
function remainingMs(record: InteractionRecord, extraMs = 0): number {
  return Math.max(1, record.createdAt + INTERACTION_TTL_SECONDS * 1000 + extraMs - Date.now());
}

/** A "thinking…" keeps its record a minute past the 15, for the sweep that tells the person. */
const DEFERRED_GRACE_MS = 60_000;

/**
 * The message a component's interaction answers on (6 and 7, and `@original` after them): the
 * component's own (3), or the one of the component that opened the modal (5). `null`: a command,
 * or a modal a command opened.
 */
function componentMessageId(record: InteractionRecord): string | null {
  if (record.type === 3) return record.messageId;
  if (record.type === 5) return record.messageId;
  return null;
}

// --- What the person gets ------------------------------------------------------------------

/** The fields every interaction event carries (docs/03). */
function stateOf(record: InteractionRecord) {
  return {
    id: record.id,
    nonce: record.nonce,
    channelId: record.channelId,
    applicationId: record.applicationId,
  };
}

async function tellUser(record: InteractionRecord, event: GatewayEvent, data: unknown) {
  await publishToUser(BigInt(record.userId), event, data);
}

/** "The app didn't respond" (`timeout`), or the interactions URL failed (`failed`, U5). */
async function announceFailure(record: InteractionRecord, reason: 'timeout' | 'failed') {
  // An autocomplete runs out silently: the web just shows no suggestions.
  if (record.type === 4) return;
  await tellUser(record, GatewayEvent.INTERACTION_FAILURE, { ...stateOf(record), reason });
}

// --- The ack -------------------------------------------------------------------------------

async function readAck(record: InteractionRecord): Promise<InteractionAck | null> {
  return parseStored(interactionAckSchema, await valkey.get(interactionAckKey(record.id)));
}

/**
 * Claims the interaction for this callback, or throws what Discord answers: `40060` if a callback
 * already won, `10062` if the timeout (or a failed HTTP delivery) did. Past the deadline, it
 * claims the timeout itself and tells the person, so the sweep has nothing left to do.
 */
async function claim(record: InteractionRecord, ack: InteractionAck): Promise<void> {
  const late = Date.now() > record.deadline;
  const value: InteractionAck = late ? { s: 'timeout' } : ack;
  const won = await valkey.set(
    interactionAckKey(record.id),
    JSON.stringify(value),
    'PX',
    remainingMs(record, DEFERRED_GRACE_MS),
    'NX',
  );
  if (won === 'OK') {
    if (!late) return;
    await valkey.zrem(INTERACTION_DEADLINES_KEY, answerDeadlineMember(record.id));
    await announceFailure(record, 'timeout');
    fail(UNKNOWN_INTERACTION);
  }
  const current = await readAck(record);
  fail(current?.s === 'answered' ? ALREADY_ACKNOWLEDGED : UNKNOWN_INTERACTION);
}

/**
 * Gives the claim back when the answer couldn't be written (AutoMod blocked it, the bot no longer
 * sees the channel…): the bot may try again within its 3 seconds, as in Discord. Past them, the
 * timeout is what stays, and the person is told.
 */
async function release(record: InteractionRecord): Promise<void> {
  if (Date.now() <= record.deadline) {
    await valkey.del(interactionAckKey(record.id));
    return;
  }
  await valkey.set(interactionAckKey(record.id), JSON.stringify({ s: 'timeout' }), 'KEEPTTL');
  await valkey.zrem(INTERACTION_DEADLINES_KEY, answerDeadlineMember(record.id));
  await announceFailure(record, 'timeout');
}

/**
 * The record as answered (`answered`, `originalMessageId`, docs/02): only if it still exists, and
 * a "thinking…" keeps it a minute past the 15 minutes (`DEFERRED_GRACE_MS`), for the sweep.
 */
function answeredRecord(record: InteractionRecord, originalMessageId: string | null) {
  return JSON.stringify({ ...record, answered: true, originalMessageId });
}

// --- Writing an answer's message -----------------------------------------------------------

/**
 * What makes the message an answer to this interaction (`messages.type`, `application_id`…). A
 * component's and a modal's answers are `default` messages (Discord's 0) whose metadata names the
 * component's or the modal's `customId` and the message it was used on.
 */
function interactionOf(record: InteractionRecord): MessageInteraction {
  if (!isCommandRecord(record)) {
    const metadata: StoredInteractionMetadata = {
      id: record.id,
      type: record.type,
      userId: record.userId,
      name: record.customId,
    };
    if (record.messageId !== null) metadata.interactedMessageId = record.messageId;
    return { type: 'default', applicationId: BigInt(record.applicationId), metadata };
  }
  const metadata: StoredInteractionMetadata = {
    id: record.id,
    type: record.type,
    userId: record.userId,
    name: record.commandName,
  };
  if (record.commandType === 2 && record.targetId !== null) metadata.targetUserId = record.targetId;
  if (record.commandType === 3 && record.targetId !== null) {
    metadata.targetMessageId = record.targetId;
  }
  return {
    type: record.commandType === 1 ? 'chat_input_command' : 'context_menu_command',
    applicationId: BigInt(record.applicationId),
    metadata,
  };
}

/** An ephemeral message as Valkey keeps it: whose interaction, and the message as it was sent. */
const storedEphemeralSchema = z.object({
  v: z.literal(1),
  interactionId: z.string(),
  applicationId: z.string(),
  userId: z.string(),
  // Built by this module and read back by it: the shape is the `Message` it wrote.
  message: z.custom<Message>((value) => typeof value === 'object' && value !== null),
  /**
   * Its files' storage keys, by attachment id (0.0.28): what to delete when it goes. Absent in
   * one written before (it had none); a 0.0.27 API ignores it and the sweep deletes them.
   */
  files: z.array(z.object({ id: z.string(), key: z.string() })).optional(),
});
export type StoredEphemeral = z.infer<typeof storedEphemeralSchema>;

/** An ephemeral message, by its id (`null`: none, or its 15 minutes are over). */
export async function readEphemeral(messageId: string | bigint): Promise<StoredEphemeral | null> {
  return parseStored(storedEphemeralSchema, await valkey.get(ephemeralMessageKey(messageId)));
}

/** The rich embeds as they go out (their images through the image proxy, like a stored one's). */
function outgoingEmbeds(embeds: readonly RichEmbed[]): { richEmbeds?: RichEmbed[] } {
  return embeds.length === 0 ? {} : { richEmbeds: embeds.map((embed) => proxiedRichEmbed(embed)) };
}

/** The components as they go out (their external images through the proxy), if there are any. */
function outgoingComponents(components: readonly StoredComponent[]): {
  components?: StoredComponent[];
} {
  return components.length === 0 ? {} : { components: proxiedComponents(components) };
}

/** An answer's components, checked against its flag and stored (no files yet: U7). */
function answerComponents(
  input: InteractionMessageInput,
  files: readonly ComponentFile[] = [],
): StoredComponent[] {
  if (input.components === null || input.components.length === 0) return [];
  // `attachment://name` names the files uploaded with the answer (U7).
  return storedComponentsFor(input.components, { v2: isComponentsV2(input.flags), files });
}

/** An answer has something to show: text, embeds or components (`50006`). */
function isEmptyAnswer(input: InteractionMessageInput): boolean {
  return (
    input.content.trim() === '' &&
    input.embeds.length === 0 &&
    (input.components === null || input.components.length === 0)
  );
}

/** The flags an answer keeps: `SUPPRESS_EMBEDS` and, with components, `IS_COMPONENTS_V2`. */
function answerFlags(input: { readonly flags: number }, components: readonly unknown[]): number {
  return (
    (input.flags & MessageFlag.SUPPRESS_EMBEDS) |
    (components.length === 0 ? 0 : input.flags & MessageFlag.IS_COMPONENTS_V2)
  );
}

/** The URL of an ephemeral message's file with that name (`attachment://name`), or null. */
function fileUrl(files: readonly NewAttachment[], name: string): string | null {
  const file = files.find((candidate) => candidate.filename === name);
  return file === undefined ? null : ephemeralAttachment(file).url;
}

/** What an ephemeral message keeps of its files: each one's storage key, by its id. */
function filesOf(files: readonly NewAttachment[]): { id: string; key: string }[] {
  return files.map((file) => ({ id: file.id.toString(), key: file.r2Key }));
}

/**
 * An ephemeral answer: a `Message` with `EPHEMERAL`, the bot as its author and what was used,
 * kept in Valkey for what's left of the 15 minutes and sent only to the person
 * (`EPHEMERAL_MESSAGE_CREATE` on `user:{id}`). Not to anyone else, not in `messages`, no unreads,
 * notifications nor previews, and no AutoMod: nobody but the person who asked for it reads it.
 * Its mentions don't notify anyone (its text keeps them). The first one of an interaction
 * carries the tab's `nonce`. Its components (0.0.27) can be pressed, only by that person.
 */
async function sendEphemeral(
  record: InteractionRecord,
  input: InteractionMessageInput,
  components: readonly StoredComponent[],
  nonce: string | null,
  /** Its files (0.0.28), already stored: they go with it (ephemeral-files.ts). */
  files: readonly NewAttachment[],
): Promise<Message> {
  const applicationId = BigInt(record.applicationId);
  const [users, content] = await Promise.all([
    db
      .select()
      .from(schema.users)
      .where(inArray(schema.users.id, [applicationId, BigInt(record.userId)]))
      .limit(2),
    // The bot's custom emojis from servers it isn't in, as `:name:`, like its messages.
    resolveAuthorEmojis(applicationId, input.content),
  ]);
  const bot = users.find((user) => user.id === applicationId);
  const person = users.find((user) => user.id.toString() === record.userId);
  const interaction = interactionOf(record);
  const id = generate();
  const message: Message = {
    id: id.toString(),
    channelId: record.channelId,
    guildId: record.guildId,
    author: bot === undefined ? null : toPublicUser(bot),
    type: interaction.type,
    content,
    replyToId: null,
    mentionsEveryone: false,
    mentionUserIds: [],
    mentionRoleIds: [],
    flags: MessageFlag.EPHEMERAL | answerFlags(input, components),
    attachments: files.map(ephemeralAttachment),
    reactions: [],
    // No link previews: they're computed for stored messages (and arrive with an update).
    embeds: [],
    editedAt: null,
    deletedAt: null,
    createdAt: createdAtOf(id),
    call: null,
    pinnedAt: null,
    automod: null,
    // `attachment://name` points at its own files (0.0.28); one that names none is dropped.
    ...outgoingEmbeds(resolveEmbedAttachments(input.embeds, (name) => fileUrl(files, name))),
    ...outgoingComponents(components),
    applicationId: record.applicationId,
    interactionMetadata: {
      ...interaction.metadata,
      ...(person === undefined ? {} : { user: toPublicUser(person) }),
    },
  };
  const stored: StoredEphemeral = {
    v: 1,
    interactionId: record.id,
    applicationId: record.applicationId,
    userId: record.userId,
    message,
    ...(files.length === 0 ? {} : { files: filesOf(files) }),
  };
  // Noted before the answer, while they're still on their way (attachment-uploads.ts).
  await keepEphemeralFiles(
    files.map((file) => file.r2Key),
    Date.now() + remainingMs(record, GRACE_MS),
  );
  await valkey.set(ephemeralMessageKey(id), JSON.stringify(stored), 'PX', remainingMs(record));
  // The nonce is the person's tab's: only their event carries it. What goes back to the bot (the
  // callback's `?with_response`, a follow-up's `?wait=true`) is the message without it, as Discord.
  await tellUser(
    record,
    GatewayEvent.EPHEMERAL_MESSAGE_CREATE,
    nonce === null ? message : { ...message, nonce },
  );
  return message;
}

/** An answer's message: ephemeral (Valkey, only to the person) or in the channel. */
async function writeAnswer(
  record: InteractionRecord,
  bot: BotActor,
  input: InteractionMessageInput,
  options: {
    readonly ephemeral: boolean;
    readonly nonce: string | null;
    log: FastifyBaseLogger;
    /** Files the API has just stored for it (0.0.27, U7). */
    readonly newAttachments?: NewAttachments | undefined;
  },
): Promise<Message> {
  const files = options.newAttachments?.files ?? [];
  if (isEmptyAnswer(input) && files.length === 0) {
    throw new BotApiResponseError(EMPTY_MESSAGE_RESPONSE);
  }
  const components = answerComponents(input, files);
  if (options.ephemeral) return sendEphemeral(record, input, components, options.nonce, files);
  return sendInteractionMessageAs(
    bot,
    BigInt(record.channelId),
    {
      content: input.content,
      richEmbeds: input.embeds,
      flags: answerFlags(input, components),
      components,
      allowedMentions: input.allowedMentions,
      interaction: interactionOf(record),
      newAttachments: options.newAttachments,
    },
    answerContext(options.log),
  );
}

/** Files with a callback that writes no message (5, 6, 8, 9): they'd belong to nothing. */
const CALLBACK_WITHOUT_MESSAGE_FILES = apiError(
  400,
  ApiJsonError.INVALID_FORM_BODY,
  'Files go with a callback that sends or updates a message (type 4 or 7).',
);

/** A message in Discord's shape for the bot that wrote it (its own: always with its content). */
async function forBot(record: InteractionRecord, message: Message): Promise<APIMessage> {
  return toBotMessage(
    {
      botId: BigInt(record.applicationId),
      flags: 0,
      channelId: BigInt(record.channelId),
      private: record.guildType !== 'server',
    },
    message,
  );
}

// --- The callback (U6, and U5 with the body of an HTTP answer) -------------------------------

/** What a callback answers: `204`, or `200` with Discord's callback response. */
export interface InteractionCallbackResult {
  readonly status: 200 | 204;
  readonly body?: unknown;
}

/**
 * **The callback**: `POST /api/v10/interactions/{id}/{token}/callback`, and what U5 calls with the
 * body of the bot's answer to an HTTP delivery (the same object Discord accepts there). The
 * contract:
 *
 * - `record`: the interaction, already found (`interactionByIdAndToken` here; U5 has it from
 *   the delivery). Its token was checked; nothing else.
 * - `body`: the callback as the bot sent it, unparsed (`{ type, data }`). Validated here against
 *   the interaction (a command takes 4, 5 and 9; a component, also 6 and 7; an autocomplete, 8; a
 *   modal sent, 4 and 5, and 6 and 7 if a component opened it): anything else is Discord's
 *   `50035`; an empty message, `50006`.
 * - `options.withResponse`: Discord's `?with_response=true`: `200` with the interaction callback
 *   response (the message it created, for a 4, or updated, for a 7) instead of `204`. U5 passes
 *   `false`.
 *
 * It throws `BotApiResponseError` with Discord's answer when it can't: `10062` (the application
 * can't answer any more, or the 3 seconds are over: the person is told then), `40060` (already
 * answered), `50035`/`50006`, and what the message path throws (AutoMod's `200000`…; then the
 * claim is given back, and the bot can try again within its 3 seconds).
 *
 * What the person gets, in this order (docs/03):
 * - **4**: `MESSAGE_CREATE` to the channel (or `EPHEMERAL_MESSAGE_CREATE` only to them, with the
 *   tab's `nonce`), then `INTERACTION_SUCCESS`;
 * - **5**: `INTERACTION_DEFERRED` with `ephemeral` (only to them, also when the message won't be
 *   ephemeral: the channel sees only the final message);
 * - **6**: `INTERACTION_SUCCESS` (the component's message stays as it is);
 * - **7**: `MESSAGE_UPDATE` of the component's message to the channel (or
 *   `EPHEMERAL_MESSAGE_UPDATE` to them), then `INTERACTION_SUCCESS`;
 * - **8**: `INTERACTION_AUTOCOMPLETE_RESULT`, the names in their language;
 * - **9**: `INTERACTION_MODAL` (only the tab of its `nonce` opens it), then `INTERACTION_SUCCESS`.
 */
export async function respondToInteraction(
  record: InteractionRecord,
  body: unknown,
  options: {
    readonly withResponse: boolean;
    readonly log: FastifyBaseLogger;
    /**
     * Files the callback's form carried (0.0.27, U7), already stored: a message's (4, and 7 when
     * it updates one). With any other type they'd go nowhere: `50035`.
     */
    readonly newAttachments?: NewAttachments | undefined;
    /** For a 7: the files the component's message keeps and the new ones (U7). */
    readonly attachments?: AttachmentChanges | undefined;
  },
): Promise<InteractionCallbackResult> {
  const parsed = parseInteractionCallback(body, record.type, {
    fromComponent: record.type === 5 && record.messageId !== null,
  });
  if (!parsed.ok) throw new BotApiResponseError(parsed.error);
  const callback = parsed.data;
  const files = options.newAttachments?.files.length ?? 0;
  const callbackType: number = callback.type;
  if (files > 0 && callbackType !== 4 && callbackType !== 7) {
    throw new BotApiResponseError(CALLBACK_WITHOUT_MESSAGE_FILES);
  }
  if (callback.type === 4 && isEmptyAnswer(callback.message) && files === 0) {
    throw new BotApiResponseError(EMPTY_MESSAGE_RESPONSE);
  }
  const bot = await answeringBot(record);
  if (bot === null) fail(UNKNOWN_INTERACTION);

  // A 7 is checked against the message before it claims anything: what doesn't fit is the bot's
  // `50035`, and its 3 seconds go on.
  const update =
    callback.type === 7 ? await prepareUpdate(record, callback.edit, options.attachments) : null;

  const ephemeral =
    callback.type === 4
      ? callback.message.ephemeral
      : callback.type === 5
        ? callback.ephemeral
        : false;
  await claim(record, { s: 'answered', type: callback.type, ephemeral });

  if (callback.type === 8) {
    await tellUser(record, GatewayEvent.INTERACTION_AUTOCOMPLETE_RESULT, {
      id: record.id,
      nonce: record.nonce,
      channelId: record.channelId,
      choices: localizeChoices(callback.choices, record.language),
    });
    await valkey.set(interactionKey(record.id), answeredRecord(record, null), 'KEEPTTL', 'XX');
    return result(options, record, { callbackType: 8, message: null, ephemeral: false });
  }

  if (callback.type === 5) {
    // Only the person sees "thinking…" (docs/03). The message comes with `PATCH @original` (or a
    // first follow-up); if nothing comes in the 15 minutes, the sweep tells them.
    await valkey
      .multi()
      .set(
        interactionKey(record.id),
        answeredRecord(record, null),
        'PX',
        remainingMs(record, DEFERRED_GRACE_MS),
        'XX',
      )
      .zrem(INTERACTION_DEADLINES_KEY, answerDeadlineMember(record.id))
      .zadd(
        INTERACTION_DEADLINES_KEY,
        record.createdAt + INTERACTION_TTL_SECONDS * 1000,
        deferredDeadlineMember(record.id),
      )
      .exec();
    await tellUser(record, GatewayEvent.INTERACTION_DEFERRED, { ...stateOf(record), ephemeral });
    return result(options, record, { callbackType: 5, message: null, ephemeral });
  }

  if (callback.type === 9) {
    // The modal waits in Valkey what's left of the interaction, for the person to send it once
    // (`interaction-modal:{id}`, docs/02); only the tab that used the command or the component
    // opens it (the `nonce`).
    const modal: InteractionModal = {
      v: 1,
      applicationId: record.applicationId,
      userId: record.userId,
      customId: callback.modal.customId,
      title: callback.modal.title,
      components: callback.modal.components,
    };
    await valkey
      .multi()
      .set(interactionModalKey(record.id), JSON.stringify(modal), 'PX', remainingMs(record))
      .set(interactionKey(record.id), answeredRecord(record, null), 'KEEPTTL', 'XX')
      .zrem(INTERACTION_DEADLINES_KEY, answerDeadlineMember(record.id))
      .exec();
    await tellUser(record, GatewayEvent.INTERACTION_MODAL, {
      ...stateOf(record),
      customId: modal.customId,
      title: modal.title,
      components: modal.components,
    });
    await tellUser(record, GatewayEvent.INTERACTION_SUCCESS, stateOf(record));
    return result(options, record, { callbackType: 9, message: null, ephemeral: false });
  }

  if (callback.type === 6 || callback.type === 7) {
    // The component's message is `@original` from now on (a later `PATCH @original` edits it).
    const target = componentMessageId(record) ?? '';
    let message: Message | null = null;
    if (update !== null) {
      try {
        message = await applyUpdate(record, bot, update, options.log);
      } catch (error) {
        await release(record);
        throw error;
      }
    }
    await valkey
      .multi()
      .set(
        interactionOriginalKey(record.id),
        JSON.stringify({
          id: target,
          // Only a note: `@original` is looked up in Valkey first anyway (`answerMessage`).
          ephemeral:
            update === null
              ? record.type === 3 && record.ephemeral
              : update.found.kind === 'ephemeral',
        }),
        'PX',
        remainingMs(record),
      )
      .set(interactionKey(record.id), answeredRecord(record, target), 'KEEPTTL', 'XX')
      .zrem(INTERACTION_DEADLINES_KEY, answerDeadlineMember(record.id))
      .exec();
    await tellUser(record, GatewayEvent.INTERACTION_SUCCESS, stateOf(record));
    return result(options, record, {
      callbackType: message === null ? 6 : 7,
      message: options.withResponse && message !== null ? await forBot(record, message) : null,
      ephemeral: false,
    });
  }

  let message: Message;
  try {
    message = await writeAnswer(record, bot, callback.message, {
      ephemeral,
      nonce: record.nonce,
      log: options.log,
      newAttachments: options.newAttachments,
    });
  } catch (error) {
    await release(record);
    throw error;
  }
  await valkey
    .multi()
    .set(
      interactionOriginalKey(record.id),
      JSON.stringify({ id: message.id, ephemeral }),
      'PX',
      remainingMs(record),
    )
    .set(interactionKey(record.id), answeredRecord(record, message.id), 'KEEPTTL', 'XX')
    .zrem(INTERACTION_DEADLINES_KEY, answerDeadlineMember(record.id))
    .exec();
  await tellUser(record, GatewayEvent.INTERACTION_SUCCESS, stateOf(record));
  return result(options, record, {
    callbackType: 4,
    message: options.withResponse ? await forBot(record, message) : null,
    ephemeral,
  });
}

/** A 7, ready to write: the component's message and the whole edit. */
interface PreparedUpdate {
  readonly found: AnswerMessage;
  readonly edit: EditMessageInput;
  readonly input: MessageInput;
}

/** The component's message (`10008` if it's gone) and the edit as it will be (`editedMessage`). */
async function prepareUpdate(
  record: InteractionRecord,
  input: MessageInput,
  attachments?: AttachmentChanges,
): Promise<PreparedUpdate> {
  const target = componentMessageId(record);
  if (target === null) fail(UNKNOWN_MESSAGE);
  const found = await answerMessage(record, target);
  const current = found.kind === 'stored' ? found.message : found.stored.message;
  return { found, edit: editedMessage(current, input, attachments), input };
}

/** Writes a 7: the stored message through the message service, an ephemeral one in Valkey. */
async function applyUpdate(
  record: InteractionRecord,
  bot: BotActor,
  update: PreparedUpdate,
  log: FastifyBaseLogger,
): Promise<Message> {
  if (update.found.kind === 'ephemeral') {
    return rewriteEphemeral(
      record,
      update.found.stored,
      update.input,
      update.edit,
      update.edit.attachments,
    );
  }
  return editInteractionMessageAs(
    bot,
    BigInt(record.channelId),
    BigInt(update.found.message.id),
    update.edit,
    answerContext(log),
  );
}

function result(
  options: { readonly withResponse: boolean },
  record: InteractionRecord,
  outcome: {
    callbackType: 4 | 5 | 6 | 7 | 8 | 9;
    message: APIMessage | null;
    ephemeral: boolean;
  },
): InteractionCallbackResult {
  if (!options.withResponse) return { status: 204 };
  return {
    status: 200,
    body: toApiCallbackResponse({ id: record.id, interactionType: record.type, ...outcome }),
  };
}

/**
 * For U5: the interactions URL failed (it answered with an error, or with something that isn't an
 * answer, or didn't answer in its 3 seconds). It claims the interaction as `failed` and tells the
 * person (`INTERACTION_FAILURE` with `failed`); a later callback gets `10062`. Does nothing if a
 * callback or the timeout already won.
 */
export async function failInteraction(record: InteractionRecord): Promise<void> {
  const won = await valkey.set(
    interactionAckKey(record.id),
    JSON.stringify({ s: 'failed' } satisfies InteractionAck),
    'PX',
    remainingMs(record),
    'NX',
  );
  if (won !== 'OK') return;
  await valkey.zrem(INTERACTION_DEADLINES_KEY, answerDeadlineMember(record.id));
  await announceFailure(record, 'failed');
}

// --- The application's webhook routes with the interaction's token -------------------------

/**
 * The interaction, answered with a message (4), "thinking…" (5) or, a component's, with its
 * message acknowledged or updated (6, 7): the webhook routes need it (Discord's `10015` before the
 * callback, for an autocomplete, and after a modal). With the bot that answers.
 */
async function answeredInteraction(
  record: InteractionRecord,
): Promise<{ bot: BotActor; ack: Extract<InteractionAck, { s: 'answered' }> }> {
  const [ack, bot] = await Promise.all([readAck(record), answeringBot(record)]);
  if (bot === null || ack?.s !== 'answered' || ack.type === 8 || ack.type === 9) {
    fail(UNKNOWN_WEBHOOK);
  }
  return { bot, ack };
}

async function readOriginal(record: InteractionRecord) {
  return parseStored(
    interactionOriginalSchema,
    await valkey.get(interactionOriginalKey(record.id)),
  );
}

/** A message of this interaction: an ephemeral one in Valkey, or one in `messages`. */
type AnswerMessage =
  | { readonly kind: 'ephemeral'; readonly stored: StoredEphemeral }
  | { readonly kind: 'stored'; readonly message: Message };

/**
 * One of this interaction's messages, by id (`@original` resolves to it first): an ephemeral one
 * of this interaction, or a message in its channel written by this application for this
 * interaction. For a component's interaction (and a modal a component opened), also the message
 * the component is on: the bot's own, or its ephemeral one for that same person. Anything else is
 * `10008`.
 */
async function answerMessage(record: InteractionRecord, messageId: string): Promise<AnswerMessage> {
  const onComponent = componentMessageId(record) === messageId;
  const ephemeral = await readEphemeral(messageId);
  if (ephemeral !== null) {
    const own = ephemeral.interactionId === record.id;
    const pressed =
      onComponent &&
      ephemeral.applicationId === record.applicationId &&
      ephemeral.userId === record.userId &&
      ephemeral.message.channelId === record.channelId;
    if (!own && !pressed) fail(UNKNOWN_MESSAGE);
    return { kind: 'ephemeral', stored: ephemeral };
  }
  let row;
  try {
    row = await requireMessage(BigInt(messageId), BigInt(record.channelId));
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) fail(UNKNOWN_MESSAGE);
    throw error;
  }
  const byBot = row.authorId?.toString() === record.applicationId;
  const answer =
    byBot &&
    row.applicationId?.toString() === record.applicationId &&
    row.interactionMetadata?.id === record.id;
  if (!answer && !(onComponent && byBot)) fail(UNKNOWN_MESSAGE);
  return { kind: 'stored', message: await messageForEvent(row, BigInt(record.applicationId)) };
}

/** `@original`'s id, or `10008` (a "thinking…" not yet edited, or deleted). */
async function originalId(record: InteractionRecord): Promise<string> {
  const original = await readOriginal(record);
  if (original === null || !('id' in original)) fail(UNKNOWN_MESSAGE);
  return original.id;
}

/** A message id of a route: `@original`, or either kind of id. */
async function messageIdOf(record: InteractionRecord, raw: string): Promise<string> {
  if (raw === '@original') return originalId(record);
  if (!/^\d{1,20}$/.test(raw)) fail(UNKNOWN_MESSAGE);
  const id = fromAnyId(BigInt(raw));
  if (id === null) fail(UNKNOWN_MESSAGE);
  return id.toString();
}

/**
 * The files of one of this interaction's messages (0.0.27, U7: a component that sends back one of
 * its attachment URLs on an edit), an ephemeral one's too (0.0.28); one that isn't there has none.
 */
export async function answerMessageAttachments(
  record: InteractionRecord,
  rawId: string,
): Promise<Message['attachments']> {
  try {
    const found = await answerMessage(record, await messageIdOf(record, rawId));
    return found.kind === 'stored' ? found.message.attachments : found.stored.message.attachments;
  } catch (error) {
    if (error instanceof BotApiResponseError) return [];
    throw error;
  }
}

/** `GET …/messages/{id|@original}`: the message, in Discord's shape. */
export async function getAnswerMessage(record: InteractionRecord, rawId: string) {
  await answeredInteraction(record);
  const found = await answerMessage(record, await messageIdOf(record, rawId));
  return forBot(record, found.kind === 'stored' ? found.message : found.stored.message);
}

/**
 * The first message after a "thinking…" (by `PATCH @original` or a first follow-up, as Discord
 * does): it becomes `@original`, ephemeral if the "thinking…" said so, and the person's
 * "thinking…" ends (`INTERACTION_SUCCESS` after the message). `null` if there's an original
 * already (or one being written): the caller does what it does with one.
 */
async function fulfilDeferred(
  record: InteractionRecord,
  bot: BotActor,
  ack: Extract<InteractionAck, { s: 'answered' }>,
  input: InteractionMessageInput,
  log: FastifyBaseLogger,
  newAttachments?: NewAttachments,
): Promise<Message | null> {
  if (ack.type !== 5) return null;
  const taken = await valkey.set(
    interactionOriginalKey(record.id),
    JSON.stringify({ pending: true }),
    'PX',
    remainingMs(record),
    'NX',
  );
  if (taken !== 'OK') return null;
  let message: Message;
  try {
    message = await writeAnswer(record, bot, input, {
      ephemeral: ack.ephemeral,
      nonce: record.nonce,
      log,
      newAttachments,
    });
  } catch (error) {
    await valkey.del(interactionOriginalKey(record.id));
    throw error;
  }
  await valkey
    .multi()
    .set(
      interactionOriginalKey(record.id),
      JSON.stringify({ id: message.id, ephemeral: ack.ephemeral }),
      'KEEPTTL',
    )
    .set(interactionKey(record.id), answeredRecord(record, message.id), 'KEEPTTL', 'XX')
    .zrem(INTERACTION_DEADLINES_KEY, deferredDeadlineMember(record.id))
    .exec();
  await tellUser(record, GatewayEvent.INTERACTION_SUCCESS, stateOf(record));
  return message;
}

/** An edit's body (Discord's `PATCH …/messages/{id}`) as a whole message, for a "thinking…". */
function editAsMessage(edit: MessageInput, ephemeral: boolean): InteractionMessageInput {
  return {
    content: edit.content ?? '',
    embeds: edit.embeds ?? [],
    allowedMentions: edit.allowedMentions,
    flags: edit.flags ?? 0,
    components: edit.components,
    ephemeral,
  };
}

/**
 * `PATCH …/messages/{id|@original}`: edits one of this interaction's messages (what isn't sent
 * stays, `editedMessage`). After a "thinking…", `@original` doesn't exist yet: this writes it.
 * After a component's 6 or 7, `@original` is the component's message. A stored one goes through
 * the message service (AutoMod, `MESSAGE_UPDATE`); an ephemeral one is rewritten in Valkey and
 * goes to the person (`EPHEMERAL_MESSAGE_UPDATE`).
 */
export async function editAnswerMessage(
  record: InteractionRecord,
  rawId: string,
  edit: MessageInput,
  log: FastifyBaseLogger,
  /** Its files (0.0.27, U7): the ones that stay and the new ones. Without it, they stay. */
  attachments?: AttachmentChanges,
): Promise<APIMessage> {
  const { bot, ack } = await answeredInteraction(record);
  if (rawId === '@original') {
    const created = await fulfilDeferred(
      record,
      bot,
      ack,
      editAsMessage(edit, ack.ephemeral),
      log,
      attachments?.add,
    );
    if (created !== null) return forBot(record, created);
  }
  const found = await answerMessage(record, await messageIdOf(record, rawId));
  if (found.kind === 'ephemeral') {
    const whole = editedMessage(found.stored.message, edit, attachments);
    return forBot(record, await rewriteEphemeral(record, found.stored, edit, whole, attachments));
  }
  const message = await editInteractionMessageAs(
    bot,
    BigInt(record.channelId),
    BigInt(found.message.id),
    editedMessage(found.message, edit, attachments),
    answerContext(log),
  );
  return forBot(record, message);
}

/**
 * An ephemeral message rewritten in Valkey with what the edit leaves (`whole`), for what's left of
 * its life, and sent to its person (`EPHEMERAL_MESSAGE_UPDATE`). `input` says what was sent (the
 * text's emojis are resolved only if the text changed).
 */
async function rewriteEphemeral(
  record: InteractionRecord,
  stored: StoredEphemeral,
  input: MessageInput,
  whole: EditMessageInput,
  /** Its files (0.0.28): the ones that stay and the new ones. Without it, they stay. */
  attachments?: AttachmentChanges,
): Promise<Message> {
  const previous = stored.message;
  const keep = attachments?.keep ?? null;
  const added = attachments?.add?.files ?? [];
  const staying =
    keep === null
      ? previous.attachments
      : previous.attachments.filter((file) => keep.includes(BigInt(file.id)));
  const files = [...staying, ...added.map(ephemeralAttachment)];
  const stays = new Set(staying.map((file) => file.id));
  const keys = [...(stored.files ?? []).filter((file) => stays.has(file.id)), ...filesOf(added)];
  const dropped = (stored.files ?? []).filter((file) => !stays.has(file.id));
  const content =
    input.content === null
      ? previous.content
      : await resolveAuthorEmojis(BigInt(record.applicationId), whole.content);
  const { richEmbeds: _previousEmbeds, components: _previousComponents, ...rest } = previous;
  // `attachment://name` points at the files it keeps or adds; one that names none is dropped.
  const embeds = resolveEmbedAttachments(
    whole.richEmbeds ?? previous.richEmbeds ?? [],
    (name) => files.find((file) => file.filename === name)?.url ?? null,
  );
  const components = whole.components ?? [];
  const flags =
    (input.flags === null
      ? previous.flags
      : (previous.flags & ~MessageFlag.SUPPRESS_EMBEDS) |
        (input.flags & MessageFlag.SUPPRESS_EMBEDS)) |
    (whole.componentsV2 === true ? MessageFlag.IS_COMPONENTS_V2 : 0);
  const message: Message = {
    ...rest,
    content,
    flags,
    attachments: files,
    editedAt: new Date().toISOString(),
    // Already proxied when they were sent; the new ones, now.
    ...(whole.richEmbeds === undefined
      ? embeds.length === 0
        ? {}
        : { richEmbeds: [...embeds] }
      : outgoingEmbeds(embeds)),
    ...outgoingComponents(components),
  };
  await keepEphemeralFiles(
    added.map((file) => file.r2Key),
    Date.now() + remainingMs(record, GRACE_MS),
  );
  const { files: _previousFiles, ...unchanged } = stored;
  const written = await valkey.set(
    ephemeralMessageKey(message.id),
    JSON.stringify({
      ...unchanged,
      message,
      ...(keys.length === 0 ? {} : { files: keys }),
    } satisfies StoredEphemeral),
    'KEEPTTL',
    'XX',
  );
  if (written !== 'OK') fail(UNKNOWN_MESSAGE);
  // What the edit dropped goes now; if storage refuses, the sweep deletes it when due.
  await dropEphemeralFiles(dropped.map((file) => file.key));
  await publishToUser(BigInt(stored.userId), GatewayEvent.EPHEMERAL_MESSAGE_UPDATE, message);
  return message;
}

/**
 * `DELETE …/messages/{id|@original}`: deletes one of this interaction's messages. A stored one
 * leaves its tombstone like any (`MESSAGE_DELETE`); an ephemeral one goes from Valkey
 * (`EPHEMERAL_MESSAGE_DELETE` to the person). `@original` after a "thinking…" that never became
 * a message ends the "thinking…" (`INTERACTION_SUCCESS`): it's how a bot acknowledges without
 * answering. After a component's 6 or 7, `@original` is the component's message (Discord's too).
 */
export async function deleteAnswerMessage(
  record: InteractionRecord,
  rawId: string,
  log: FastifyBaseLogger,
): Promise<void> {
  const { bot, ack } = await answeredInteraction(record);
  if (rawId === '@original' && ack.type === 5) {
    const ended = await valkey.set(
      interactionOriginalKey(record.id),
      JSON.stringify({ deleted: true }),
      'PX',
      remainingMs(record),
      'NX',
    );
    if (ended === 'OK') {
      await valkey.zrem(INTERACTION_DEADLINES_KEY, deferredDeadlineMember(record.id));
      await tellUser(record, GatewayEvent.INTERACTION_SUCCESS, stateOf(record));
      return;
    }
  }
  const id = await messageIdOf(record, rawId);
  const found = await answerMessage(record, id);
  if (found.kind === 'ephemeral') {
    const removed = await valkey.del(ephemeralMessageKey(id));
    if (removed === 0) fail(UNKNOWN_MESSAGE);
    // Its files go with it (0.0.28); if storage refuses, the sweep deletes them when due.
    await dropEphemeralFiles((found.stored.files ?? []).map((file) => file.key));
    await publishToUser(BigInt(found.stored.userId), GatewayEvent.EPHEMERAL_MESSAGE_DELETE, {
      id,
      channelId: record.channelId,
    });
  } else {
    await deleteMessageAs(bot, BigInt(record.channelId), BigInt(id), answerContext(log));
  }
  if (rawId === '@original') {
    await valkey.set(
      interactionOriginalKey(record.id),
      JSON.stringify({ deleted: true }),
      'KEEPTTL',
    );
  }
}

/**
 * `POST /webhooks/{app}/{token}`: a follow-up, ephemeral with `flags: 64`. After a "thinking…"
 * whose message hasn't come, the first one becomes `@original` (as Discord does). Before the
 * callback, or for an autocomplete, `10015`.
 */
export async function sendFollowUp(
  record: InteractionRecord,
  input: InteractionMessageInput,
  log: FastifyBaseLogger,
  /** Files the follow-up's form carried (0.0.27, U7), already stored. */
  newAttachments?: NewAttachments,
): Promise<APIMessage> {
  const { bot, ack } = await answeredInteraction(record);
  const original = await fulfilDeferred(record, bot, ack, input, log, newAttachments);
  if (original !== null) return forBot(record, original);
  const message = await writeAnswer(record, bot, input, {
    ephemeral: input.ephemeral,
    nonce: null,
    log,
    newAttachments,
  });
  return forBot(record, message);
}

/** The webhook object an application's token route returns (`GET /webhooks/{app}/{token}`). */
export function applicationWebhook(record: InteractionRecord): Record<string, unknown> {
  return {
    type: 3,
    id: compatId(record.applicationId),
    name: null,
    avatar: null,
    channel_id: compatId(record.channelId),
    guild_id: record.guildType === 'server' ? compatId(record.guildId) : null,
    application_id: compatId(record.applicationId),
  };
}

// --- The timeout sweep ----------------------------------------------------------------------

/** How often the sweep runs, and the lock that keeps it to one API at a time. */
const SWEEP_EVERY_MS = 500;
const SWEEP_LOCK = 'interactions:timeouts:lock';
/** At most this many deadlines per pass; more, the next pass without waiting. */
const SWEEP_BATCH = 200;

/**
 * Pops what's due from the sorted set, atomically: two sweeps that overlap never get the same
 * member. KEYS[1] the set; ARGV: now (ms), how many.
 */
const POP_DUE_SCRIPT = `
local due = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, tonumber(ARGV[2]))
if #due > 0 then redis.call('ZREM', KEYS[1], unpack(due)) end
return due
`;

/**
 * One pass of the sweep: every deadline that's due. A `t:{id}` the callback didn't claim becomes
 * `timeout` (the person gets `INTERACTION_FAILURE`); a `d:{id}` whose "thinking…" never got its
 * message tells the person the same. Returns how many it popped.
 */
export async function sweepInteractionTimeouts(now = Date.now()): Promise<number> {
  const due = (await valkey.eval(
    POP_DUE_SCRIPT,
    1,
    INTERACTION_DEADLINES_KEY,
    String(now),
    String(SWEEP_BATCH),
  )) as string[];
  if (due.length === 0) return 0;

  const pipeline = valkey.pipeline();
  for (const member of due) {
    const id = member.slice(2);
    pipeline.get(interactionKey(id));
    if (member.startsWith('t:')) {
      pipeline.set(
        interactionAckKey(id),
        JSON.stringify({ s: 'timeout' } satisfies InteractionAck),
        'PX',
        INTERACTION_TTL_SECONDS * 1000,
        'NX',
      );
    } else {
      pipeline.get(interactionOriginalKey(id));
    }
  }
  const results = (await pipeline.exec()) ?? [];
  const failures: InteractionRecord[] = [];
  due.forEach((member, index) => {
    const [recordError, raw] = results[index * 2] ?? [null, null];
    const [secondError, second] = results[index * 2 + 1] ?? [null, null];
    if (recordError !== null || secondError !== null) return;
    const record = parseInteractionRecord(typeof raw === 'string' ? raw : null);
    if (record === null) return;
    if (member.startsWith('t:')) {
      if (second === 'OK') failures.push(record);
    } else if (second === null) {
      failures.push(record);
    } else {
      const original = parseStored(
        interactionOriginalSchema,
        typeof second === 'string' ? second : null,
      );
      if (original !== null && 'pending' in original) failures.push(record);
    }
  });
  await Promise.all(failures.map((record) => announceFailure(record, 'timeout')));
  return due.length;
}

/**
 * Every 500 ms, in one API (the lock, as the other jobs): the deadlines that are due. Started in
 * index.ts. Returns how to stop it.
 */
export function scheduleInteractionTimeouts(): () => void {
  let running = false;
  const pass = async (): Promise<void> => {
    if (running) return;
    const taken = await valkey.set(
      SWEEP_LOCK,
      generate().toString(),
      'PX',
      SWEEP_EVERY_MS - 50,
      'NX',
    );
    if (taken !== 'OK') return;
    running = true;
    try {
      while ((await sweepInteractionTimeouts()) === SWEEP_BATCH) {
        /* keep going */
      }
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => {
    pass().catch((error: unknown) => {
      logger.error({ err: error }, 'failed to sweep the interactions’ timeouts');
    });
  }, SWEEP_EVERY_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
  };
}
