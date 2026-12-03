/**
 * The message actions, with an explicit actor (docs/12, 12.2; docs/02, domain services):
 * sending, editing and deleting a message, adding and removing one's own reaction, "is typing"
 * and reading (a page, or one message).
 *
 * Each one does, in this order and only here, what used to live in the `/api/v1` handlers:
 * the access and the permission (or the thread's rules), the feature limits, the rate limit,
 * AutoMod, slowmode, Postgres, the event and the accessory bits. The routes only validate the
 * shape, build the actor and the context, and translate the answer. `/api/v1` and `/api/v10`
 * call the same functions: a security fix here reaches both.
 *
 * The send path is the critical one (docs/01, the critical flow, < 120 ms): nothing here adds a
 * query or a round trip to what the route did before. The `phase` names are the
 * Server-Timing ones (`infra/latency/measure.mjs` reads them).
 */
import { GatewayEvent } from '@klang/protocol';
import {
  ErrorCode,
  MessageFlag,
  Permission,
  componentFlagIssues,
  embedsSuppressed,
  has,
  messagePlainText,
  parseReactionEmoji,
  resolveComponentAttachments,
  type AllowedMentions,
  type CreatePoll,
  type InputComponent,
  type Message,
  type RichEmbed,
  type StoredComponent,
} from '@klang/shared';

import type { NewAttachments } from '../attachments.js';
import { automodFor, enforceAutomod, messageTextForAutomod } from '../automod/check.js';
import { customEmojiReaction, resolveAuthorEmojis } from '../emojis.js';
import { ApiError } from '../errors.js';
import { publishToConversation } from '../gateway.js';
import { scheduleLinkPreviews } from '../link-previews/index.js';
import { narrowMentions, resolveMentions } from '../mentions.js';
import {
  addReaction,
  bulkDeleteMessages,
  deleteMessage,
  editMessage,
  listMessages,
  messageForEvent,
  removeReaction,
  requireMessage,
  suppressEmbeds,
  type AttachmentChanges,
  type MessageInteraction,
} from '../messages.js';
import { refreshExcerpts } from '../notifications.js';
import {
  assertPermission,
  requireConversationAccess,
  requireConversationPermission,
  type ChannelAccess,
} from '../permissions.js';
import { BUCKETS } from '../rate-limit.js';
import { inBackground, mentionText, sendMessage } from '../send-message.js';
import { takeSlowmodeTurn } from '../slowmode.js';
import { countReaction } from '../stats/count.js';
import { assertCanWrite } from '../threads.js';
import { phase } from '../timing.js';
import { assertNotLimited } from '../validity.js';

import { accessAs, type Actor, type BotActor, type ServiceContext } from './actor.js';

/**
 * The access to a conversation channel with a permission, as it applies to the actor. A
 * person goes exactly through `requireConversationPermission`; a bot, through the same access
 * without the verification level (`accessAs`).
 */
export async function conversationPermissionAs(
  actor: Actor,
  channelId: bigint,
  permission: bigint,
): Promise<ChannelAccess> {
  if (actor.kind === 'user') {
    return requireConversationPermission(channelId, actor.userId, permission);
  }
  return assertPermission(
    accessAs(actor, await requireConversationAccess(channelId, actor.userId)),
    permission,
  );
}

/** Writing in a channel or a thread (`assertCanWrite`), as it applies to the actor. */
async function writableAccessAs(actor: Actor, channelId: bigint): Promise<ChannelAccess> {
  return assertCanWrite(accessAs(actor, await requireConversationAccess(channelId, actor.userId)));
}

// --- Sending ---

/** What a message carries, already validated by the route (ids as `bigint`). */
export interface SendMessageInput {
  readonly content: string;
  /** Replying to a message of the same channel (`message_reference` in `/api/v10`). */
  readonly replyToId?: bigint | undefined;
  readonly attachmentIds?: readonly bigint[] | undefined;
  /**
   * Files the API has just stored for this message (a bot's, 0.0.27, U7; attachment-uploads.ts):
   * their rows are written with it. They need `ATTACH_FILES`, like `attachmentIds`.
   */
  readonly newAttachments?: NewAttachments | undefined;
  /** The client's, to reconcile its optimistic paint; it goes back in the event. */
  readonly nonce?: string | undefined;
  /** A poll (docs/02, polls): the message goes without text or attachments. */
  readonly poll?: CreatePoll | undefined;
  /** A sticker from a server the actor is in (docs/02, server stickers). */
  readonly stickerId?: bigint | undefined;
  /** Rich embeds, already cleaned (`cleanRichEmbeds`): a bot's. The app doesn't send them. */
  readonly richEmbeds?: readonly RichEmbed[] | undefined;
  /** `SUPPRESS_EMBEDS` and, with components, `IS_COMPONENTS_V2` (a bot's). */
  readonly flags?: number | undefined;
  /** Discord's `allowed_mentions` (a bot's): narrows the mentions that count, never widens them. */
  readonly allowedMentions?: AllowedMentions | null | undefined;
  /**
   * A bot's components (0.0.27), in the input form (`componentsFromApi`, @klang/bot-api): they're
   * checked against the flag and their files resolved here (`storedComponentsFor`). People never
   * send them: an actor that isn't a bot gets a 400.
   */
  readonly components?: readonly InputComponent[] | undefined;
  /**
   * The files this message carries, by name, for the components' `attachment://name` (U7 fills
   * it with the ones uploaded with the message; each is also in `attachmentIds`).
   */
  readonly files?: readonly ComponentFile[] | undefined;
}

/** A file of the message, as a component names it (`attachment://filename`). */
export interface ComponentFile {
  readonly id: bigint | string;
  readonly filename: string;
}

/**
 * A bot's components ready to store (0.0.27; docs/02, "Componentes de mensajes"): checked
 * against the flag the message will have (`componentFlagIssues`: on an edit without `flags`,
 * the message's own) and each `attachment://name` resolved to one of the message's files
 * (`files`: the ones uploaded with it, U7, or on an edit the ones it already has). Anything
 * wrong is a 400 with the field's path, which `/api/v10` answers as Discord's `50035`.
 */
export function storedComponentsFor(
  components: readonly InputComponent[],
  options: { readonly v2: boolean; readonly files: readonly ComponentFile[] },
): StoredComponent[] {
  const issues = componentFlagIssues(components, options.v2);
  if (issues.length > 0) {
    throw new ApiError(
      ErrorCode.INVALID_BODY,
      400,
      issues.map((issue) => ({
        path: ['components', ...issue.path].join('.'),
        message: issue.message,
      })),
    );
  }
  const byName = new Map(options.files.map((file) => [file.filename, file.id.toString()]));
  const resolved = resolveComponentAttachments(components, (name) => byName.get(name) ?? null);
  if (!resolved.ok) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, [
      {
        path: 'components',
        message: `No file of this message is called ${resolved.missing.join(', ')}.`,
      },
    ]);
  }
  return resolved.components;
}

/** Components are a bot's: a person's request with them is a 400 (they never get stored). */
function assertComponentsAllowed(actor: Actor, components: readonly unknown[] | undefined): void {
  if (actor.kind !== 'bot' && components !== undefined && components.length > 0) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, [
      { path: 'components', message: 'Only bots send components.' },
    ]);
  }
}

/**
 * Sends a message as the actor: `POST /channels/:id/messages`. Checks, in this order:
 *
 * 1. seeing the channel and writing in it (`SEND_MESSAGES`, or writing in a thread and that
 *    it isn't locked; a timeout takes it away, `4010`), and the verification level (`4060`,
 *    not for bots);
 * 2. the `direct_messages` limit in a DM or a group;
 * 3. `ATTACH_FILES` if it carries attachments;
 * 4. the per-channel rate limit (`BUCKETS.message`);
 * 5. AutoMod, over the text, the poll and the embeds (`4020`; it counts towards the limit
 *    above and doesn't spend the slowmode turn);
 * 6. slowmode, the channel's (in a thread, its channel's), with its turn given back if the
 *    message doesn't go out after all (`6009`).
 *
 * Then `sendMessage`: emojis, mentions, the reply, the sticker, Postgres, the event (with the
 * nonce) and, after answering, the accessory bits.
 */
export async function sendMessageAs(
  actor: Actor,
  channelId: bigint,
  input: SendMessageInput,
  ctx: ServiceContext,
): Promise<Message> {
  // In a thread, `SEND_MESSAGES` is writing in it (`threadPermissions`); a locked one says so.
  assertComponentsAllowed(actor, input.components);
  const components =
    input.components === undefined || input.components.length === 0
      ? undefined
      : storedComponentsFor(input.components, {
          v2: ((input.flags ?? 0) & MessageFlag.IS_COMPONENTS_V2) !== 0,
          // The ones uploaded with it (a bot's form, U7) count as the message's files.
          files: [...(input.files ?? []), ...(input.newAttachments?.files ?? [])],
        });
  const access = await phase('permissions', () => writableAccessAs(actor, channelId));
  const { parent, guildId, guildType, permissions, channel } = access;
  // A `direct_messages` limit (docs/02, limiting features): from the account state the
  // actor already carries, without another query; not in the permissions, which are per guild.
  if (guildType !== 'server') assertNotLimited(actor.account, 'direct_messages');
  // Attaching asks for its own permission, like asking for the upload: before, someone who
  // could only write attached files uploaded in another channel (docs/09, the 0.0.22
  // review). From the same access, without another query.
  if ((input.attachmentIds?.length ?? 0) > 0 || (input.newAttachments?.files.length ?? 0) > 0) {
    assertPermission(access, Permission.ATTACH_FILES);
  }
  // The AutoMod rules, if they apply: with the cache warm they're already there; otherwise,
  // they're loaded at the same time as the rate limit (docs/02, AutoMod).
  const automod = automodFor(access);
  await phase('rate-limit', () =>
    ctx.rateLimit(BUCKETS.message, `${channelId.toString()}:${actor.userId.toString()}`),
  );
  // A block counts towards the limit above: whoever insists doesn't fill the channel with
  // alerts. It goes before slowmode: a blocked message doesn't spend the turn (the client
  // doesn't wait after an error other than `6009` either).
  await phase('automod', () =>
    enforceAutomod({
      automod,
      access,
      authorId: actor.userId,
      // A poll's question and answers, an embed's texts and a bot's components are read like
      // the text: they reach the whole channel just the same (docs/09, the 0.0.22 review).
      content: messageTextForAutomod({ ...input, components }),
      log: ctx.log,
    }),
  );
  // Slowmode (docs/02): the value comes from the cached access, without going to Postgres.
  const turn = await phase('slowmode', () =>
    takeSlowmodeTurn({
      channelId,
      userId: actor.userId,
      // A thread takes its channel's slowmode (docs/02, threads), counted in the thread.
      seconds: (parent ?? channel).rateLimitPerUser,
      permissions,
      retryAfter: ctx.retryAfter,
    }),
  );

  try {
    return await sendMessage({
      guildId,
      channelId,
      authorId: actor.userId,
      permissions,
      guildType,
      account: actor.account,
      reopenDmWith: access.reopenDmWith,
      acceptRequestWith: access.acceptRequestWith,
      thread: parent === null ? null : { row: channel, parent },
      content: input.content,
      replyToId: input.replyToId,
      attachmentIds: input.attachmentIds === undefined ? undefined : [...input.attachmentIds],
      newAttachments: input.newAttachments,
      nonce: input.nonce,
      poll: input.poll,
      stickerId: input.stickerId,
      richEmbeds: input.richEmbeds,
      flags: input.flags,
      components,
      allowedMentions: input.allowedMentions,
      log: ctx.log,
    });
  } catch (error) {
    // It didn't go out: nobody waits for a message nobody has seen.
    await turn.release();
    throw error;
  }
}

// --- Editing ---

export interface EditMessageInput {
  readonly content: string;
  /**
   * The author's rich embeds (a bot's), already cleaned: they replace the ones it had. Without
   * them, they stay. The app doesn't send them.
   */
  readonly richEmbeds?: readonly RichEmbed[] | undefined;
  /** Discord's `allowed_mentions` (a bot's), as when sending. */
  readonly allowedMentions?: AllowedMentions | null | undefined;
  /**
   * A bot's files on an edit (0.0.27, U7): the ones that stay and the new ones. Without it, they
   * stay. New ones need `ATTACH_FILES` (an interaction's answer doesn't: `answeringAccessAs`).
   */
  readonly attachments?: AttachmentChanges | undefined;
  /**
   * A bot's components as the message will have them (0.0.27), already checked and resolved
   * (`storedComponentsFor`): they replace the stored ones (`[]` removes them), and their text
   * displays' mentions count. Without them, they stay (the app never sends them).
   */
  readonly components?: readonly StoredComponent[] | undefined;
  /** Turns `IS_COMPONENTS_V2` on (a bot's edit that makes the message v2); never off. */
  readonly componentsV2?: boolean | undefined;
  /**
   * Turns `SUPPRESS_EMBEDS` on (a bot's `flags`): its link previews go, as with a person's
   * "Remove previews" (`suppressEmbeds`). Never off.
   */
  readonly suppressEmbeds?: boolean | undefined;
}

/**
 * Edits one's own message as the actor: `PATCH /channels/:id/messages/:id`. Editing is
 * writing: whoever can no longer write there (blocked in a DM, timed out, a channel closed to
 * them, a locked thread) doesn't rewrite what's there either. Then the `direct_messages`
 * limit, the edit bucket and AutoMod, as when sending (a message doesn't sneak in by changing
 * it later). Mentions are recomputed but don't notify again.
 */
export async function editMessageAs(
  actor: Actor,
  channelId: bigint,
  messageId: bigint,
  input: EditMessageInput,
  ctx: ServiceContext,
): Promise<Message> {
  const access = await phase('permissions', () => writableAccessAs(actor, channelId));
  if (access.guildType !== 'server') assertNotLimited(actor.account, 'direct_messages');
  // New files on an edit ask for the same permission as sending them (0.0.27, U7).
  if ((input.attachments?.add?.files.length ?? 0) > 0) {
    assertPermission(access, Permission.ATTACH_FILES);
  }
  await phase('rate-limit', () => ctx.rateLimit(BUCKETS.messageEdit, actor.userId.toString()));
  return editWithAccess(actor, access, channelId, messageId, input, ctx);
}

/** Editing once the access and the limits are checked: AutoMod, Postgres and the event. */
async function editWithAccess(
  actor: Actor,
  access: ChannelAccess,
  channelId: bigint,
  messageId: bigint,
  input: EditMessageInput,
  ctx: ServiceContext,
): Promise<Message> {
  const { parent, guildId, guildType, permissions } = access;
  const automod = automodFor(access);
  await phase('automod', () =>
    enforceAutomod({
      automod,
      access,
      authorId: actor.userId,
      // The embeds' texts and the components too, as when sending (`messageTextForAutomod`).
      content: messageTextForAutomod(input),
      editingId: messageId,
      log: ctx.log,
    }),
  );
  // As when sending: emojis from servers you're not in, as `:name:`, at the same time as the
  // mentions (send-message.ts): changing an emoji doesn't create mentions.
  const [content, mentions] = await phase('prepare', () =>
    Promise.all([
      resolveAuthorEmojis(actor.userId, input.content),
      resolveMentions({
        guildId,
        content: mentionText(input.content, input.components),
        authorPermissions: permissions,
        guildType,
      }).then((resolved) => narrowMentions(resolved, input.allowedMentions)),
    ]),
  );
  const message = await phase('edit', () =>
    editMessage(messageId, channelId, actor.userId, content, mentions, input.richEmbeds, {
      components: input.components,
      componentsV2: input.componentsV2,
      suppressEmbeds: input.suppressEmbeds,
      attachments: input.attachments,
    }),
  );

  await phase('publish', () =>
    publishToConversation(parent, guildId, GatewayEvent.MESSAGE_UPDATE, message),
  );
  // The bell's excerpt of whoever it mentioned, with the new text (in the background).
  inBackground(ctx.log, 'refresh the bell excerpts', () =>
    refreshExcerpts(
      BigInt(message.id),
      guildId,
      messagePlainText(message.content, message.components),
    ),
  );
  // The new links' ones (those of the remaining links already go in the message).
  if (!embedsSuppressed(message.flags)) {
    scheduleLinkPreviews({
      id: BigInt(message.id),
      guildId,
      authorId: actor.userId,
      content: message.content,
      previous: message.embeds,
    });
  }
  return message;
}

// --- A bot's answers to an interaction (0.0.26, U6) ---

/**
 * The bot's access where a person used its command, for answering it (docs/12, 12.4): seeing
 * the channel is enough. As in Discord, an answer doesn't need `SEND_MESSAGES` nor waits for
 * slowmode, and spends no channel bucket: the person chose to use the command there
 * (`USE_APPLICATION_COMMANDS`, checked when it was used), and each interaction has its own
 * bucket (the route's). A bot that no longer sees the channel gets "unknown channel".
 */
async function answeringAccessAs(actor: BotActor, channelId: bigint): Promise<ChannelAccess> {
  const access = accessAs(actor, await requireConversationAccess(channelId, actor.userId));
  if (access.guildType !== 'server') assertNotLimited(actor.account, 'direct_messages');
  return access;
}

/** A bot's answer to an interaction: a message like any other, with what was used. */
export interface InteractionMessageInput {
  readonly content: string;
  readonly richEmbeds?: readonly RichEmbed[] | undefined;
  /** `SUPPRESS_EMBEDS` and, with components, `IS_COMPONENTS_V2`. */
  readonly flags?: number | undefined;
  readonly allowedMentions?: AllowedMentions | null | undefined;
  /** The components (0.0.27), already checked and resolved (`storedComponentsFor`). */
  readonly components?: readonly StoredComponent[] | undefined;
  readonly interaction: MessageInteraction;
  /** Files the API has just stored for it (0.0.27, U7). */
  readonly newAttachments?: NewAttachments | undefined;
}

/**
 * Sends a bot's answer to an interaction (the callback's message, `@original` after a
 * "thinking…", or a follow-up) where the command was used. The access as `answeringAccessAs`
 * says; AutoMod as for any of the bot's messages (its text reaches the whole channel); then the
 * one message path (`sendMessage`): Postgres, `MESSAGE_CREATE`, unreads, notifications and
 * previews. Mentions with the bot's permissions there, narrowed by `allowed_mentions`.
 */
export async function sendInteractionMessageAs(
  actor: BotActor,
  channelId: bigint,
  input: InteractionMessageInput,
  ctx: ServiceContext,
): Promise<Message> {
  const access = await phase('permissions', () => answeringAccessAs(actor, channelId));
  const { parent, guildId, guildType, permissions, channel } = access;
  await phase('automod', () =>
    enforceAutomod({
      automod: automodFor(access),
      access,
      authorId: actor.userId,
      content: messageTextForAutomod(input),
      log: ctx.log,
    }),
  );
  return sendMessage({
    guildId,
    channelId,
    authorId: actor.userId,
    permissions,
    guildType,
    account: actor.account,
    reopenDmWith: access.reopenDmWith,
    acceptRequestWith: access.acceptRequestWith,
    thread: parent === null ? null : { row: channel, parent },
    content: input.content,
    richEmbeds: input.richEmbeds,
    flags: input.flags,
    components: input.components,
    allowedMentions: input.allowedMentions,
    interaction: input.interaction,
    newAttachments: input.newAttachments,
    log: ctx.log,
  });
}

/**
 * Edits a bot's answer to an interaction (`PATCH …/messages/@original` or a follow-up's, with
 * the interaction's token): the access as when sending it, and AutoMod, Postgres and
 * `MESSAGE_UPDATE` as any edit. Which message may be edited (this interaction's, this bot's) is
 * the route's.
 */
export async function editInteractionMessageAs(
  actor: BotActor,
  channelId: bigint,
  messageId: bigint,
  input: EditMessageInput,
  ctx: ServiceContext,
): Promise<Message> {
  const access = await phase('permissions', () => answeringAccessAs(actor, channelId));
  return editWithAccess(actor, access, channelId, messageId, input, ctx);
}

// --- Suppressing a message's previews ---

/**
 * Turns `SUPPRESS_EMBEDS` on in a message (a bot's `PATCH` with only `flags`): its link
 * previews go, as with a person's "Remove previews" (`DELETE /api/v1/…/embeds`, the same rule):
 * its own, or anyone's with `MANAGE_MESSAGES`. With the edit bucket, and not marked as edited.
 */
export async function suppressEmbedsAs(
  actor: Actor,
  channelId: bigint,
  messageId: bigint,
  ctx: ServiceContext,
): Promise<Message> {
  const { parent, guildId, permissions } = accessAs(
    actor,
    await requireConversationAccess(channelId, actor.userId),
  );
  await ctx.rateLimit(BUCKETS.messageEdit, actor.userId.toString());
  const message = await suppressEmbeds(
    messageId,
    channelId,
    actor.userId,
    has(permissions, Permission.MANAGE_MESSAGES),
  );
  await publishToConversation(parent, guildId, GatewayEvent.MESSAGE_UPDATE, message);
  return message;
}

// --- Deleting ---

/**
 * Deletes a message as the actor: `DELETE /channels/:id/messages/:id`. One's own, or anyone's
 * with `MANAGE_MESSAGES` in the channel (a tombstone already there is removed from the
 * history). With the edit bucket. Publishes `MESSAGE_DELETE` and, if it was pinned, the
 * unpinning.
 */
export async function deleteMessageAs(
  actor: Actor,
  channelId: bigint,
  messageId: bigint,
  ctx: ServiceContext,
): Promise<void> {
  const { parent, guildId, permissions } = accessAs(
    actor,
    await requireConversationAccess(channelId, actor.userId),
  );
  await ctx.rateLimit(BUCKETS.messageEdit, actor.userId.toString());
  const { row: deleted, removed: purged } = await deleteMessage(
    messageId,
    channelId,
    actor.userId,
    has(permissions, Permission.MANAGE_MESSAGES),
  );

  await publishToConversation(parent, guildId, GatewayEvent.MESSAGE_DELETE, {
    id: messageId.toString(),
    channelId: channelId.toString(),
    guildId: guildId.toString(),
    ...(purged ? { purged: true } : {}),
  });
  // Deleting a pinned one unpins it (docs/02): the others' pinned list too.
  if (deleted.pinnedAt !== null) {
    await publishToConversation(parent, guildId, GatewayEvent.CHANNEL_PINS_UPDATE, {
      guildId: guildId.toString(),
      channelId: channelId.toString(),
      messageId: messageId.toString(),
      pinnedAt: null,
    });
  }
}

/**
 * Deletes several messages of a channel at once (a bot's bulk delete, 0.0.25): `MANAGE_MESSAGES`
 * in the channel, also for its own (as in Discord), so never in a DM or a group, where nobody
 * has it (docs/04). The bulk delete bucket, then a tombstone each in one transaction
 * (`bulkDeleteMessages`: what isn't there is skipped) and one `MESSAGE_DELETE_BULK`, which is
 * what a `MESSAGE_DELETE` each would be. Like any delete, it isn't written to the audit log
 * (docs/04). Returns the ids it deleted.
 *
 * The ids come already checked by the route (how many, how old): that's Discord's contract,
 * not Klang's.
 */
export async function bulkDeleteMessagesAs(
  actor: Actor,
  channelId: bigint,
  messageIds: readonly bigint[],
  ctx: ServiceContext,
): Promise<bigint[]> {
  const { parent, guildId } = await conversationPermissionAs(
    actor,
    channelId,
    Permission.MANAGE_MESSAGES,
  );
  await ctx.rateLimit(BUCKETS.bulkDelete, actor.userId.toString());
  const deleted = await bulkDeleteMessages(channelId, [...new Set(messageIds)]);
  if (deleted.length === 0) return deleted;

  await publishToConversation(parent, guildId, GatewayEvent.MESSAGE_DELETE_BULK, {
    ids: deleted.map(String),
    channelId: channelId.toString(),
    guildId: guildId.toString(),
  });
  return deleted;
}

// --- One's own reactions ---

/**
 * Adds the actor's reaction: `PUT …/reactions/:emoji/@me`. With `ADD_REACTIONS` (and the
 * verification level, not for bots), the `direct_messages` limit and the reaction bucket. A
 * custom emoji is stored as the message already has it, or with its real name if it's the
 * first; and only if it can be used (docs/02, server emojis). `false` if it was already there
 * (no event).
 *
 * `emoji` is the route's, already validated (`reactionEmojiSchema`).
 */
export async function addOwnReactionAs(
  actor: Actor,
  channelId: bigint,
  messageId: bigint,
  emoji: string,
  ctx: ServiceContext,
): Promise<boolean> {
  const { parent, guildId, guildType } = await phase('permissions', () =>
    conversationPermissionAs(actor, channelId, Permission.ADD_REACTIONS),
  );
  if (guildType !== 'server') assertNotLimited(actor.account, 'direct_messages');
  await phase('rate-limit', () => ctx.rateLimit(BUCKETS.reaction, actor.userId.toString()));
  const parsed = parseReactionEmoji(emoji);
  const stored =
    parsed?.kind === 'custom' ? await customEmojiReaction(messageId, actor.userId, parsed) : emoji;
  const added = await phase('react', () => addReaction(messageId, channelId, actor.userId, stored));
  if (!added) return false;
  countReaction(guildId, channelId, actor.userId);

  await phase('publish', () =>
    publishToConversation(parent, guildId, GatewayEvent.MESSAGE_REACTION_ADD, {
      messageId: messageId.toString(),
      channelId: channelId.toString(),
      guildId: guildId.toString(),
      userId: actor.userId.toString(),
      emoji: stored,
    }),
  );
  return true;
}

/**
 * Removes the actor's reaction: `DELETE …/reactions/:emoji/@me`. Seeing the channel is
 * enough (one can always take back one's own). `false` if it wasn't there (no event).
 */
export async function removeOwnReactionAs(
  actor: Actor,
  channelId: bigint,
  messageId: bigint,
  emoji: string,
): Promise<boolean> {
  const { parent, guildId } = await requireConversationAccess(channelId, actor.userId);
  const removed = await removeReaction(messageId, channelId, actor.userId, emoji);
  if (!removed) return false;

  await publishToConversation(parent, guildId, GatewayEvent.MESSAGE_REACTION_REMOVE, {
    messageId: messageId.toString(),
    channelId: channelId.toString(),
    guildId: guildId.toString(),
    userId: actor.userId.toString(),
    emoji,
  });
  return true;
}

// --- "Is typing" ---

/**
 * "Is typing" as the actor: `POST /channels/:id/typing`. Not stored anywhere (docs/02).
 * Whoever can't write here isn't "typing" either (`SEND_MESSAGES`, the verification level for
 * people, and the `direct_messages` limit), with its own bucket per channel. The event carries
 * the `guildId`: that makes the gateway filter it by `VIEW_CHANNEL`, like a message.
 */
export async function triggerTypingAs(
  actor: Actor,
  channelId: bigint,
  ctx: ServiceContext,
): Promise<void> {
  const { parent, guildId, guildType } = await conversationPermissionAs(
    actor,
    channelId,
    Permission.SEND_MESSAGES,
  );
  if (guildType !== 'server') assertNotLimited(actor.account, 'direct_messages');
  // Each notice is an event to the whole server: with its own bucket, apart from the global one.
  await ctx.rateLimit(BUCKETS.typing, `${channelId.toString()}:${actor.userId.toString()}`);

  await publishToConversation(parent, guildId, GatewayEvent.TYPING_START, {
    guildId: guildId.toString(),
    channelId: channelId.toString(),
    userId: actor.userId.toString(),
    timestamp: Math.floor(Date.now() / 1000),
  });
}

// --- Reading ---

/** A page's cursor (at most one of the three) and its size, already validated. */
export interface MessagePageQuery {
  readonly before?: bigint | undefined;
  readonly after?: bigint | undefined;
  readonly around?: bigint | undefined;
  readonly limit?: number | undefined;
  /** Without the deleted ones (`listMessages`): what a bot reads. */
  readonly withoutTombstones?: boolean | undefined;
}

/**
 * A page of the channel's messages as the actor sees them (its reactions' `me`, its votes),
 * from newest to oldest: `GET /channels/:id/messages`. Seeing the channel is enough.
 */
export async function listMessagesAs(
  actor: Actor,
  channelId: bigint,
  query: MessagePageQuery,
): Promise<Message[]> {
  await requireConversationAccess(channelId, actor.userId);
  return listMessages({
    channelId,
    viewerId: actor.userId,
    before: query.before,
    after: query.after,
    around: query.around,
    limit: query.limit,
    withoutTombstones: query.withoutTombstones,
  });
}

/**
 * One message of the channel as the actor sees it: `GET /channels/:id/messages/:id`
 * (`/api/v10`; the app reads pages). Seeing the channel is enough; a deleted message, or one
 * from another channel, is `UNKNOWN_MESSAGE` (404).
 */
export async function getMessageAs(
  actor: Actor,
  channelId: bigint,
  messageId: bigint,
): Promise<Message> {
  await requireConversationAccess(channelId, actor.userId);
  return messageForEvent(await requireMessage(messageId, channelId), actor.userId);
}
