/**
 * Message pipeline.
 *
 * It's written once and serves DMs, groups and servers, because the three are the same
 * `guild` with a different `type` (docs/02). Duplicating it is the classic mistake.
 *
 * What rules here is latency: the goal is for everyone else to see the message in less
 * than 120 ms from the POST (docs/01). That's why there isn't a single query per message:
 * everything that comes with a page —authors, attachments and reactions— is fetched in
 * bulk.
 */
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  schema,
  sql,
  type SQL,
} from '@klang/db';
import {
  ErrorCode,
  MESSAGE_PAGE_SIZE,
  MAX_REACTION_EMOJIS,
  MessageFlag,
  generate,
  interactionMetadataSchema,
  hasEmbedAttachmentReferences,
  pollEndSummarySchema,
  resolveEmbedAttachments,
  urlsForEmbeds,
  type InteractionMetadata,
  type Attachment,
  type Poll,
  type Message,
  type RolePanel,
  type TicketPanel,
  type ReactionSummary,
  type PollAnswer,
  type PollEndSummary,
  type MessageSticker,
  type MessageTicket,
  type MessageWebhook,
  type MessageThread,
  type RichEmbed,
  type StoredComponent,
  type StoredInteractionMetadata,
} from '@klang/shared';

import {
  detachMessageAttachments,
  disposeInBackground,
  keysByMessage,
} from './attachment-disposal.js';
import { assertAttachmentsFit, insertNewAttachments, type NewAttachments } from './attachments.js';
import { db } from './db.js';
import { env } from './env.js';
import { ApiError } from './errors.js';
import {
  proxiedComponents,
  proxiedPreview,
  proxiedRichEmbed,
  proxiedWebhook,
} from './image-proxy.js';
import type { Mentions } from './mentions.js';
import { forgetExcerpts } from './notifications.js';
import { toPoll, pollsOf, newPollRow, type PollRow } from './polls.js';
import { rolePanelsOf } from './role-panels/availability.js';
import { createdAtOf, toPublicUser } from './serializers.js';
import { messageStickerOf, stickersById } from './stickers.js';
import { threadSummariesOf } from './threads.js';
import { ticketPanelsOf, ticketsOf } from './tickets/read.js';

export type MessageRow = typeof schema.messages.$inferSelect;

/** An emoji's count on a message, with whether the viewer already reacted. */
interface ReactionCount {
  count: number;
  me: boolean;
}

type ReactionTally = Map<string, ReactionCount>;

export interface ListMessagesOptions {
  readonly channelId: bigint;
  readonly viewerId: bigint;
  readonly before?: bigint | undefined;
  readonly after?: bigint | undefined;
  readonly around?: bigint | undefined;
  readonly limit?: number | undefined;
  /**
   * Leave the deleted ones (tombstones) out in the query, not after it: bots never see them
   * (`/api/v10`), and a page shortened by tombstones reads as the end of the history to their
   * libraries (discord.py stops paging on a page under 100).
   */
  readonly withoutTombstones?: boolean | undefined;
}

/**
 * A page of messages, from newest to oldest.
 *
 * Always by cursor and never with OFFSET: with OFFSET, asking for page 200
 * forces Postgres to walk and throw away 10,000 rows, and besides messages get duplicated
 * or skipped if a new one arrives while you page.
 */
/**
 * Out with the removed tombstones. Hand-written SQL because Drizzle has no bitwise AND;
 * it runs over the row the `(channel_id, id)` index already brings, without its own index
 * (they're few).
 */
const notRemoved = sql`(${schema.messages.flags} & ${MessageFlag.REMOVED}) = 0`;

export async function listMessages(options: ListMessagesOptions): Promise<Message[]> {
  const limit = options.limit ?? MESSAGE_PAGE_SIZE;
  const { channelId } = options;
  // Over the rows the `(channel_id, id)` index already brings, like `notRemoved`.
  const visible =
    options.withoutTombstones === true ? isNull(schema.messages.deletedAt) : undefined;

  // Backwards from an id (included or not) or from the present. It uses the
  // (channel_id, id) index just like the normal page.
  const older = (from: bigint | undefined, inclusive: boolean, howMany: number) =>
    db
      .select()
      .from(schema.messages)
      .where(
        // Deleted ones are included: they're shown as a tombstone, without content or
        // attachments. Removed tombstones (`QUITADO`), not.
        and(
          eq(schema.messages.channelId, channelId),
          notRemoved,
          visible,
          from === undefined
            ? undefined
            : inclusive
              ? lte(schema.messages.id, from)
              : lt(schema.messages.id, from),
        ),
      )
      .orderBy(desc(schema.messages.id))
      .limit(howMany);

  // Forwards: the closest first, and then they're flipped so the page comes out like all
  // of them, from newest to oldest.
  const newer = async (from: bigint, howMany: number) =>
    (
      await db
        .select()
        .from(schema.messages)
        .where(
          and(
            eq(schema.messages.channelId, channelId),
            notRemoved,
            visible,
            gt(schema.messages.id, from),
          ),
        )
        .orderBy(asc(schema.messages.id))
        .limit(howMany)
    ).reverse();

  let rows: MessageRow[];
  if (options.around !== undefined) {
    // Half and half, with the message itself in the half of the older ones.
    const after = Math.floor(limit / 2);
    const [newOnes, oldOnes] = await Promise.all([
      newer(options.around, after),
      older(options.around, true, limit - after),
    ]);
    rows = [...newOnes, ...oldOnes];
  } else if (options.after !== undefined) {
    rows = await newer(options.after, limit);
  } else {
    rows = await older(options.before, false, limit);
  }

  return hydrate(rows, options.viewerId);
}

/**
 * Fills a batch of messages with everything that comes with them.
 *
 * Three queries in total, whether fifty messages or one. Doing it message by message
 * would be the classic N+1 and it would show in the initial load, which is exactly what
 * the acceptance criterion measures.
 */
export async function hydrate(rows: readonly MessageRow[], viewerId: bigint): Promise<Message[]> {
  if (rows.length === 0) return [];
  const extras = await extrasOf(
    rows.map((row) => row.id),
    // The authors and, in a bot's answers, who used the command (its `interactionMetadata.user`):
    // the same query.
    rows.flatMap((row) => [row.authorId, interactionUserIdOf(row)]),
    { viewerId, pollIds: withPoll(rows) },
    withRolePanel(rows),
    { panels: liveOfType(rows, 'ticket_panel'), welcomes: ticketWelcomes(rows) },
    withSticker(rows),
    viewerId,
    withThread(rows),
  );
  return withExtras(rows, extras);
}

/**
 * The messages with a thread (`HAS_THREAD`, docs/02, threads), also a tombstone: its thread
 * goes on (“The original message was deleted”). Only they are asked about, like polls.
 */
function withThread(rows: readonly MessageRow[]): bigint[] {
  return rows.filter((row) => (row.flags & MessageFlag.HAS_THREAD) !== 0).map((row) => row.id);
}

/** The live messages of a type: only they are asked about. */
function liveOfType(rows: readonly MessageRow[], type: MessageRow['type']): bigint[] {
  return rows.filter((row) => row.deletedAt === null && row.type === type).map((row) => row.id);
}

/**
 * The tickets' welcomes (the `ticket_event` of `opened`), which carry the ticket: its id is
 * the ticket's (docs/02, tickets).
 */
function ticketWelcomes(rows: readonly MessageRow[]): bigint[] {
  return rows
    .filter(
      (row) =>
        row.deletedAt === null &&
        row.type === 'ticket_event' &&
        row.ticketEvent?.action === 'opened',
    )
    .map((row) => row.id);
}

/**
 * The stickers of the live messages that carry one (docs/02, server stickers): only
 * they are asked about, and a page without stickers asks nothing.
 */
function withSticker(rows: readonly MessageRow[]): bigint[] {
  return rows.flatMap((row) =>
    row.deletedAt === null && row.stickerId !== null ? [row.stickerId] : [],
  );
}

/** The live messages that carry a poll (the `ENCUESTA` bit): only they are asked about. */
function withPoll(rows: readonly MessageRow[]): bigint[] {
  return rows
    .filter((row) => row.deletedAt === null && (row.flags & MessageFlag.HAS_POLL) !== 0)
    .map((row) => row.id);
}

/** The live role panels: only they are asked about (docs/02, role panels). */
function withRolePanel(rows: readonly MessageRow[]): bigint[] {
  return rows
    .filter((row) => row.deletedAt === null && row.type === 'role_panel')
    .map((row) => row.id);
}

type UserRow = typeof schema.users.$inferSelect;
type AttachmentRow = typeof schema.attachments.$inferSelect;
/** A message's reactions with one emoji: how many, and whether the viewer is among them. */
interface ReactionTallyRow {
  readonly messageId: bigint;
  readonly emoji: string;
  readonly count: number;
  readonly me: boolean;
}

interface Extras {
  readonly authors: readonly UserRow[];
  readonly attachmentRows: readonly AttachmentRow[];
  readonly reactionRows: readonly ReactionTallyRow[];
  /** The polls of those that carry one, as seen by the viewer (docs/02, polls). */
  readonly polls: ReadonlyMap<bigint, Poll>;
  /** The role panels of those that are one, with what each button can grant right now. */
  readonly rolePanels: ReadonlyMap<bigint, RolePanel>;
  /** The ticket panels, with which buttons open right now (docs/02, tickets). */
  readonly ticketPanels: ReadonlyMap<bigint, TicketPanel>;
  /** Each welcome's ticket, by the message's id (which is the ticket's). */
  readonly tickets: ReadonlyMap<bigint, MessageTicket>;
  /**
   * The stickers that still exist, by their id (docs/02, server stickers). One
   * that isn't here has been deleted: its message carries `sticker: null`.
   */
  readonly stickers: ReadonlyMap<bigint, MessageSticker>;
  /** Each message's thread (same id), for its “N replies” (docs/02, threads). */
  readonly threads?: ReadonlyMap<bigint, MessageThread> | undefined;
}

/**
 * What comes with some messages: their authors, attachments, reactions and polls, at once
 * (one round trip). It only needs the ids, so when editing it runs alongside the `UPDATE`.
 */
async function extrasOf(
  messageIds: readonly bigint[],
  authorIdsOfRows: readonly (bigint | null)[],
  polls: { readonly viewerId: bigint; readonly pollIds: readonly bigint[] } | null,
  rolePanelIds: readonly bigint[] = [],
  ofTickets: { readonly panels: readonly bigint[]; readonly welcomes: readonly bigint[] } = {
    panels: [],
    welcomes: [],
  },
  /** Their stickers' ids, or the promise of finding them (when editing, without the row yet). */
  stickers: readonly bigint[] | Promise<ReadonlyMap<bigint, MessageSticker>> = [],
  /** Who reads them: `me` in the reactions. */
  viewerId: bigint | null = null,
  /** Those with a thread (`HAS_THREAD`): one query for all of them, none if there are none. */
  threadIds: readonly bigint[] = [],
): Promise<Extras> {
  const authorIds = [...new Set(authorIdsOfRows.filter((id) => id !== null))];
  const [
    authors,
    attachmentRows,
    reactionRows,
    pollMap,
    rolePanelMap,
    ticketPanels,
    tickets,
    stickerMap,
    threadMap,
  ] = await Promise.all([
    authorIds.length === 0
      ? []
      : db
          .select()
          .from(schema.users)
          .where(inArray(schema.users.id, authorIds))
          .limit(authorIds.length),
    db
      .select()
      .from(schema.attachments)
      .where(inArray(schema.attachments.messageId, [...messageIds]))
      // In the order they were uploaded (the id is a snowflake): without this, Postgres
      // returns them however it likes and the viewer jumped between them out of order.
      .orderBy(asc(schema.attachments.id))
      .limit(500),
    // Counted in Postgres, one row per message and emoji, in the order they were first
    // used: before, every reaction row came (`LIMIT 1000` with no order), and a message with
    // a thousand left the rest of the page without theirs (docs/09, the 0.0.22 review).
    // Bounded by the cap of different emojis per message (twice, for older messages).
    db
      .select({
        messageId: schema.reactions.messageId,
        emoji: schema.reactions.emoji,
        count: sql<number>`count(*)::int`,
        me:
          viewerId === null
            ? sql<boolean>`false`
            : sql<boolean>`bool_or(${schema.reactions.userId} = ${viewerId})`,
      })
      .from(schema.reactions)
      .where(inArray(schema.reactions.messageId, [...messageIds]))
      .groupBy(schema.reactions.messageId, schema.reactions.emoji)
      .orderBy(schema.reactions.messageId, sql`min(${schema.reactions.createdAt})`)
      .limit(messageIds.length * MAX_REACTION_EMOJIS * 2),
    // A page without polls (almost all of them) asks nothing.
    polls === null || polls.pollIds.length === 0
      ? new Map<bigint, Poll>()
      : pollsOf(polls.pollIds, polls.viewerId),
    // Nor a page without role panels (almost all of them).
    rolePanelIds.length === 0 ? new Map<bigint, RolePanel>() : rolePanelsOf(rolePanelIds),
    // Nor without ticket panels or a ticket's welcomes.
    ticketPanelsOf(ofTickets.panels),
    ticketsOf(ofTickets.welcomes),
    // Nor without stickers (almost all of them): by the primary key of `guild_stickers`.
    stickers instanceof Promise ? stickers : stickersById(stickers),
    // Nor without threads (almost all of them): by the primary key of `channels`.
    threadSummariesOf(threadIds),
  ]);
  return {
    authors,
    attachmentRows,
    reactionRows,
    polls: pollMap,
    rolePanels: rolePanelMap,
    ticketPanels,
    tickets,
    stickers: stickerMap,
    threads: threadMap,
  };
}

function toAttachment(row: AttachmentRow): Attachment {
  return {
    id: row.id.toString(),
    filename: row.filename,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    width: row.width,
    height: row.height,
    durationMs: row.durationMs,
    url: `${env.R2_PUBLIC_BASE_URL}/${row.r2Key}`,
    placeholder: row.placeholder,
    // The alt text (0.0.28), only when it has one: most attachments don't, and every message
    // page carries them.
    ...(row.description === null ? {} : { description: row.description }),
  };
}

/** The `me` of the reactions comes already computed for the viewer (`extrasOf`). */
function withExtras(rows: readonly MessageRow[], extras: Extras): Message[] {
  const authorById = new Map(extras.authors.map((author) => [author.id, author]));

  const attachmentsByMessage = new Map<bigint, Attachment[]>();
  for (const row of extras.attachmentRows) {
    if (row.messageId === null) continue;
    const list = attachmentsByMessage.get(row.messageId) ?? [];
    list.push(toAttachment(row));
    attachmentsByMessage.set(row.messageId, list);
  }

  // The counters are aggregated here, on read: they're not stored (docs/02).
  const reactionsByMessage = new Map<bigint, ReactionTally>();
  for (const row of extras.reactionRows) {
    const byEmoji = reactionsByMessage.get(row.messageId) ?? new Map<string, ReactionCount>();
    byEmoji.set(row.emoji, { count: row.count, me: row.me });
    reactionsByMessage.set(row.messageId, byEmoji);
  }

  return rows.map((row) =>
    toMessage(row, {
      author: row.authorId === null ? null : (authorById.get(row.authorId) ?? null),
      interactionUser: authorById.get(interactionUserIdOf(row) ?? -1n) ?? null,
      attachments: attachmentsByMessage.get(row.id) ?? [],
      reactions: [...(reactionsByMessage.get(row.id) ?? new Map<string, ReactionCount>())].map(
        ([emoji, summary]): ReactionSummary => ({ emoji, count: summary.count, me: summary.me }),
      ),
      poll: extras.polls.get(row.id) ?? null,
      rolePanel: extras.rolePanels.get(row.id) ?? null,
      ticketPanel: extras.ticketPanels.get(row.id) ?? null,
      ticket: extras.tickets.get(row.id) ?? null,
      sticker: row.stickerId === null ? null : (extras.stickers.get(row.stickerId) ?? null),
      thread: extras.threads?.get(row.id) ?? null,
    }),
  );
}

function toMessage(
  row: MessageRow,
  extras: {
    author: typeof schema.users.$inferSelect | null;
    attachments: Attachment[];
    reactions: ReactionSummary[];
    poll: Poll | null;
    rolePanel: RolePanel | null;
    ticketPanel: TicketPanel | null;
    ticket: MessageTicket | null;
    /** The sticker as it is now, or null if it's been deleted (or there's none). */
    sticker: MessageSticker | null;
    /** Its thread (same id), if it has `HAS_THREAD` and the thread still exists. */
    thread: MessageThread | null;
    /** In a bot's answer to a command: who used it (`interactionMetadata.user`). */
    interactionUser?: typeof schema.users.$inferSelect | null | undefined;
  },
): Message {
  // Only those carrying a poll have the field (and not a `null` on every message). Nothing
  // is left of a deleted one: its poll went with it.
  const poll = row.deletedAt === null ? extras.poll : null;
  return {
    ...(poll === null ? {} : { poll }),
    id: row.id.toString(),
    channelId: row.channelId.toString(),
    guildId: row.guildId.toString(),
    author: extras.author ? toPublicUser(extras.author) : null,
    type: row.type,
    // A tombstone says nothing: not even what a row from before 0.0.22 kept (the staff's
    // removal only set `deletedAt`).
    content: row.deletedAt === null ? row.content : '',
    replyToId: row.replyToId?.toString() ?? null,
    mentionsEveryone: row.mentionsEveryone,
    mentionUserIds: row.deletedAt === null ? row.mentionUserIds.map((id) => id.toString()) : [],
    mentionRoleIds: row.deletedAt === null ? row.mentionRoleIds.map((id) => id.toString()) : [],
    flags: row.flags,
    // A deleted one is a tombstone: neither its attachments nor its reactions go out.
    // Before, the files' URL kept traveling with the deleted message.
    attachments: row.deletedAt === null ? extras.attachments : [],
    reactions: row.deletedAt === null ? extras.reactions : [],
    // Link previews, the same: of a deleted one not even its image's URL is left. Their images
    // go out through the image proxy (docs/09, 0.0.25), like the rich embeds' below.
    embeds:
      row.deletedAt === null ? (row.embeds?.map((embed) => proxiedPreview(embed)) ?? null) : [],
    editedAt: row.editedAt?.toISOString() ?? null,
    deletedAt: row.deletedAt?.toISOString() ?? null,
    createdAt: createdAtOf(row.id),
    call:
      row.type === 'call_started'
        ? {
            endedAt: row.callEndedAt?.toISOString() ?? null,
            participantIds: (row.callParticipantIds ?? []).map((id) => id.toString()),
          }
        : null,
    pinnedAt: row.pinnedAt?.toISOString() ?? null,
    automod: row.type === 'automod_alert' && row.deletedAt === null ? (row.automod ?? null) : null,
    ...(row.type === 'member_join' ? { welcome: row.welcomeVariant ?? 0 } : {}),
    // Only live panels: nothing is left of a deleted one (its row went with it).
    ...(row.type === 'role_panel' && row.deletedAt === null ? { rolePanel: extras.rolePanel } : {}),
    // Tickets, the same (docs/02, tickets): the live panel, and each line with what
    // happened; the welcome, also, with its ticket.
    ...(row.type === 'ticket_panel' && row.deletedAt === null
      ? { ticketPanel: extras.ticketPanel }
      : {}),
    ...(row.type === 'ticket_event' && row.deletedAt === null
      ? {
          ticketEvent: row.ticketEvent ?? null,
          ...(row.ticketEvent?.action === 'opened' ? { ticket: extras.ticket } : {}),
        }
      : {}),
    // The sticker, only on those that carry one (docs/02, server stickers): `null` if
    // it's been deleted, and the client renders its placeholder. Nothing is left of a
    // deleted one, like its attachments.
    ...(row.stickerId !== null && row.deletedAt === null ? { sticker: extras.sticker } : {}),
    // A webhook's message (docs/02, incoming webhooks): who it says it's from, also on its
    // tombstone (which says nothing else); and its rich embeds, only while it's alive.
    ...webhookPart(row),
    // Its thread's “N replies” (docs/02, threads), only on those that have one.
    ...(extras.thread === null ? {} : { thread: extras.thread }),
    // A poll's end (docs/02, polls): what it kept of the poll, only while the notice lives.
    ...pollEndPart(row),
    ...(row.richEmbeds !== null && row.richEmbeds.length > 0 && row.deletedAt === null
      ? { richEmbeds: row.richEmbeds.map((embed) => proxiedRichEmbed(embed)) }
      : {}),
    // A bot's components (0.0.27), only on the live messages that have them: the field doesn't
    // travel in the others. Read as stored (validated when written), external images through the
    // image proxy.
    ...(row.components !== null && row.components.length > 0 && row.deletedAt === null
      ? { components: proxiedComponents(row.components) }
      : {}),
    // A bot's answer to a command (0.0.26): which application and what was used, by whom. Also on
    // its tombstone, like a webhook's author: "Ana used /dado" still says whose answer it was.
    ...interactionPart(row, extras.interactionUser ?? null),
  };
}

/** Who used the command a bot's answer comes from, or `null` (any other message). */
export function interactionUserIdOf(row: MessageRow): bigint | null {
  const userId = row.interactionMetadata?.userId;
  return userId === undefined || !/^\d{1,20}$/.test(userId) ? null : BigInt(userId);
}

/**
 * `applicationId` and `interactionMetadata` of a bot's answer (`messages.application_id`,
 * `interaction_metadata`), with who used it as they are now. What doesn't validate isn't handed
 * out: the client paints the message as a plain bot message, as with an older API.
 */
function interactionPart(
  row: MessageRow,
  user: typeof schema.users.$inferSelect | null,
): { applicationId?: string; interactionMetadata?: InteractionMetadata } {
  if (row.applicationId === null) return {};
  const parsed = interactionMetadataSchema.safeParse(row.interactionMetadata);
  return {
    applicationId: row.applicationId.toString(),
    ...(parsed.success
      ? {
          interactionMetadata: {
            ...parsed.data,
            ...(user?.deletedAt !== null ? {} : { user: toPublicUser(user) }),
          },
        }
      : {}),
  };
}

/**
 * The result a live `poll_result` notice keeps (`poll_end`, docs/02, polls), validated when read
 * like a poll's answers: whatever doesn't comply isn't handed out, and the client paints the
 * notice without it, as with an older API.
 */
function pollEndPart(row: MessageRow): { pollEnd: PollEndSummary } | Record<string, never> {
  if (row.type !== 'poll_result' || row.deletedAt !== null || row.pollEnd === null) return {};
  const parsed = pollEndSummarySchema.safeParse(row.pollEnd);
  return parsed.success ? { pollEnd: parsed.data } : {};
}

/** Who a webhook's message says it's from (`webhook_author` and the webhook's id). */
function webhookPart(row: MessageRow): { webhook: MessageWebhook } | Record<string, never> {
  if (row.webhookId === null || row.webhookAuthor === null) return {};
  // Another site's avatar (a message's `avatar_url`) goes out through the image proxy.
  return {
    webhook: proxiedWebhook({
      id: row.webhookId.toString(),
      name: row.webhookAuthor.name,
      avatarUrl: row.webhookAuthor.avatarUrl,
    }),
  };
}

export interface CreateMessageOptions {
  readonly channelId: bigint;
  readonly guildId: bigint;
  /** `null` only in a webhook's message, which carries `webhook` instead. */
  readonly authorId: bigint | null;
  readonly content: string;
  readonly replyToId?: bigint | undefined;
  readonly attachmentIds?: readonly bigint[] | undefined;
  /**
   * Files the API has just stored for this message (a bot's or a webhook's, 0.0.27, U7): their
   * rows are written in the message's transaction. The embeds' `attachment://` images point at them.
   */
  readonly newAttachments?: NewAttachments | undefined;
  readonly nonce?: string | undefined;
  /** Already resolved: only the ones that count (see mentions.ts). */
  readonly mentions?: Mentions | undefined;
  /** A system message; text ones are deduced by themselves (`default` or `reply`). */
  readonly type?: 'call_started' | undefined;
  /** A poll, with its answers already prepared (`preparePollAnswers`). */
  readonly poll?:
    | {
        readonly question: string;
        readonly answers: readonly PollAnswer[];
        readonly allowMultiselect: boolean;
        /** In hours. */
        readonly duration: number;
      }
    | undefined;
  /**
   * The sticker, already checked (`sendableSticker`, docs/02, server stickers): one from a server
   * the writer is in. With it, the message can go without text.
   */
  readonly sticker?: MessageSticker | undefined;
  /**
   * An incoming webhook's message (docs/02, incoming webhooks): the webhook and the name and
   * avatar it publishes with. Its author is `null`.
   */
  readonly webhook?: MessageWebhook | undefined;
  /** The rich embeds a webhook's service wrote, already cleaned (`cleanRichEmbeds`). */
  readonly richEmbeds?: readonly RichEmbed[] | undefined;
  /**
   * Flags the sender asked for: `SUPPRESS_EMBEDS` (a webhook's `flags`) and, with components,
   * `IS_COMPONENTS_V2` (a bot's, 0.0.27). Nothing else counts.
   */
  readonly flags?: number | undefined;
  /**
   * A bot's components (0.0.27), already checked and resolved (`storedComponentsFor`,
   * services/messages.ts). Only bots and an application's webhooks send them.
   */
  readonly components?: readonly StoredComponent[] | undefined;
  /**
   * A bot's answer to an interaction (0.0.26, U6): its type, the application and what was used.
   * The author is the bot.
   */
  readonly interaction?: MessageInteraction | undefined;
}

/**
 * What makes a message a bot's answer to an interaction (`messages.type`, `application_id`…): a
 * command's is `chat_input_command` or `context_menu_command`; a component's or a modal's
 * (0.0.27), `default`, as Discord's 0.
 */
export interface MessageInteraction {
  readonly type: 'chat_input_command' | 'context_menu_command' | 'default';
  readonly applicationId: bigint;
  /** Without `user`: it's added when read (`interactionPart`). */
  readonly metadata: StoredInteractionMetadata;
}

/** The URL of the new file stored with this name (Discord matches `attachment://` by name). */
function newAttachmentUrl(
  files: readonly { readonly filename: string; readonly r2Key: string }[],
  name: string,
): string | null {
  const file = files.find((candidate) => candidate.filename === name);
  return file === undefined ? null : `${env.R2_PUBLIC_BASE_URL}/${file.r2Key}`;
}

export async function createMessage(options: CreateMessageOptions): Promise<Message> {
  const system = options.type !== undefined;
  const poll = options.poll;
  const sticker = options.sticker;
  const newFiles = options.newAttachments?.files ?? [];
  const hasFiles = (options.attachmentIds?.length ?? 0) > 0 || newFiles.length > 0;
  // A poll goes on its own: the question is the poll, no text or files (same in Discord).
  if (poll !== undefined && (options.content.trim() !== '' || hasFiles)) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      poll: 'A poll goes on its own: no text or attachments.',
    });
  }
  // Nor with a sticker: the poll goes on its own.
  if (poll !== undefined && sticker !== undefined) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      poll: 'A poll goes on its own: no sticker.',
    });
  }
  // `attachment://name` images and icons, to this message's new files (or dropped).
  const richEmbeds = resolveEmbedAttachments(options.richEmbeds ?? [], (name) =>
    newAttachmentUrl(newFiles, name),
  );
  const components = options.components ?? [];
  if (
    !system &&
    poll === undefined &&
    sticker === undefined &&
    options.content.trim() === '' &&
    !hasFiles &&
    richEmbeds.length === 0 &&
    components.length === 0
  ) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      content: 'An empty message with no attachments isn’t a message.',
    });
  }

  // Only a message from the same conversation can be replied to: the id travels in the
  // event and the reply notifies its author, so one from another channel would serve to
  // bother someone who can't see you (or to probe which ids exist). Deleted is fine: the
  // tombstone is quoted.
  //
  // The author is needed for the event: it's asked for now, and it runs alongside the rest
  // (the reply check and the `INSERT`), without a round trip of its own.
  // (With `.then`: a Drizzle query runs every time it's awaited.)
  const authorId = options.authorId;
  // A bot's answer also carries who used the command: the same query.
  const interactionUserId =
    options.interaction === undefined ? null : BigInt(options.interaction.metadata.userId);
  const userIds = [authorId, interactionUserId].filter((id) => id !== null);
  const author: Promise<UserRow[]> =
    userIds.length === 0
      ? Promise.resolve([])
      : db
          .select()
          .from(schema.users)
          .where(inArray(schema.users.id, userIds))
          .limit(userIds.length)
          .then((rows) => rows);
  // So there's no rejected promise left with nobody awaiting it if we exit earlier.
  author.catch(() => undefined);
  if (options.replyToId !== undefined) {
    const [quoted] = await db
      .select({ id: schema.messages.id })
      .from(schema.messages)
      .where(
        and(
          eq(schema.messages.id, options.replyToId),
          eq(schema.messages.channelId, options.channelId),
        ),
      )
      .limit(1);
    if (!quoted) throw new ApiError(ErrorCode.UNKNOWN_MESSAGE, 404);
  }

  const id = generate();
  const newRow = {
    id,
    channelId: options.channelId,
    guildId: options.guildId,
    authorId: options.authorId,
    type:
      options.type ??
      options.interaction?.type ??
      (options.replyToId === undefined ? 'default' : 'reply'),
    content: options.content,
    replyToId: options.replyToId ?? null,
    mentionUserIds: options.mentions?.userIds ?? [],
    mentionRoleIds: options.mentions?.roleIds ?? [],
    mentionsEveryone: options.mentions?.everyone ?? false,
    flags:
      (poll === undefined ? 0 : MessageFlag.HAS_POLL) |
      ((options.flags ?? 0) & MessageFlag.SUPPRESS_EMBEDS) |
      // v2 only with components to show (a webhook's `flags` can't make an empty v2 message).
      (components.length === 0 ? 0 : (options.flags ?? 0) & MessageFlag.IS_COMPONENTS_V2),
    components: components.length === 0 ? null : [...components],
    stickerId: sticker === undefined ? null : BigInt(sticker.id),
    webhookId: options.webhook === undefined ? null : BigInt(options.webhook.id),
    webhookAuthor:
      options.webhook === undefined
        ? null
        : { name: options.webhook.name, avatarUrl: options.webhook.avatarUrl },
    richEmbeds: richEmbeds.length === 0 ? null : [...richEmbeds],
    applicationId: options.interaction?.applicationId ?? null,
    interactionMetadata: options.interaction?.metadata ?? null,
  } as const;

  // The path of almost every message: an `INSERT … RETURNING` and nothing else (docs/01,
  // a message's path). No transaction (that's two more round trips, the BEGIN and
  // the COMMIT) nor reading the row again: a freshly made message has no reactions, and
  // the author is already there. With attachments, yes: the message and its attachments
  // go together or not at all.
  let row: MessageRow | undefined;
  let attachments: readonly AttachmentRow[] = [];
  let pollRow: PollRow | undefined;
  const attachmentIds = [...new Set(options.attachmentIds ?? [])];
  if (poll !== undefined) {
    // The message and its poll go together or not at all.
    [row, pollRow] = await db.transaction(async (tx) => {
      const [inserted] = await tx.insert(schema.messages).values(newRow).returning();
      const [thePoll] = await tx
        .insert(schema.polls)
        .values(
          newPollRow({
            messageId: id,
            channelId: options.channelId,
            guildId: options.guildId,
            ...poll,
          }),
        )
        .returning();
      return [inserted, thePoll] as const;
    });
  } else if (newFiles.length > 0 && options.newAttachments !== undefined) {
    // Files the API stored itself: their rows are born with the message (docs/02), never orphans.
    const uploads = options.newAttachments;
    [row, attachments] = await db.transaction(async (tx) => {
      const [inserted] = await tx.insert(schema.messages).values(newRow).returning();
      return [inserted, await insertNewAttachments(tx, id, uploads)] as const;
    });
  } else if (attachmentIds.length === 0 || authorId === null) {
    [row] = await db.insert(schema.messages).values(newRow).returning();
  } else {
    [row, attachments] = await db.transaction(async (tx) => {
      const [inserted] = await tx.insert(schema.messages).values(newRow).returning();
      // The attachments stop being orphans once hooked to the message.
      const hooked = await tx
        .update(schema.attachments)
        .set({ messageId: id })
        .where(
          and(
            inArray(schema.attachments.id, attachmentIds),
            eq(schema.attachments.uploaderId, authorId),
            isNull(schema.attachments.messageId),
          ),
        )
        .returning();
      // Every one, or none: someone else's, one already in another message or one that
      // doesn't exist undo the message. They used to be dropped silently.
      if (hooked.length !== attachmentIds.length) {
        throw new ApiError(ErrorCode.INVALID_BODY, 400, { attachmentIds: 'Unknown attachment.' });
      }
      // The size was checked in the channel where the upload was requested: here, in this
      // message's (docs/15). If it doesn't fit, the transaction is undone and the
      // attachment stays an orphan.
      await assertAttachmentsFit(hooked, options.guildId, authorId);
      return [inserted, hooked] as const;
    });
  }
  if (!row) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);

  const [message] = withExtras([row], {
    authors: await author,
    // In the order they were uploaded, like when reading them (`extrasOf`).
    attachmentRows: [...attachments].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    reactionRows: [],
    // Freshly made: no votes (the event goes the same to everyone, so nobody carries `me`).
    polls: new Map(pollRow === undefined ? [] : [[id, toPoll(pollRow, undefined, [])]]),
    rolePanels: new Map(),
    ticketPanels: new Map(),
    tickets: new Map(),
    // Already checked when preparing the send: not one more query.
    stickers: new Map(sticker === undefined ? [] : [[BigInt(sticker.id), sticker]]),
  });
  if (!message) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);

  // The nonce only travels back to the author: it's what lets them reconcile the message
  // they already painted grey, without it showing up twice.
  return options.nonce === undefined ? message : { ...message, nonce: options.nonce };
}

/**
 * A message already read, with everything that comes with it, to send it in an event.
 * Like in `editMessage`, it goes as seen by its author: the client keeps the reactions it
 * already had (they reach it with their own events).
 */
export async function messageForEvent(row: MessageRow, viewerId: bigint): Promise<Message> {
  const [message] = await hydrate([row], viewerId);
  if (!message) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
  return message;
}

/**
 * The message, **from that channel** and not deleted, or 404.
 *
 * The channel isn't decoration: permissions are checked on the URL's channel, so a
 * message from another channel can't sneak in through it. Without this condition,
 * whoever had `MANAGE_MESSAGES` in a channel of theirs could delete any message on the
 * platform (one in someone else's DM included) just by knowing its id, and react or reply
 * to messages in channels they don't see (phase 9 audit, docs/09).
 *
 * Index: the primary key of `messages` (`id`), and the channel is filtered on that row.
 */
export async function requireMessage(messageId: bigint, channelId: bigint): Promise<MessageRow> {
  const [row] = await db
    .select()
    .from(schema.messages)
    .where(and(eq(schema.messages.id, messageId), eq(schema.messages.channelId, channelId)))
    .limit(1);

  if (!row) throw new ApiError(ErrorCode.UNKNOWN_MESSAGE, 404);
  if (row.deletedAt !== null) throw new ApiError(ErrorCode.UNKNOWN_MESSAGE, 404);
  return row;
}

async function requireOwnMessage(
  messageId: bigint,
  channelId: bigint,
  authorId: bigint,
): Promise<MessageRow> {
  const row = await requireMessage(messageId, channelId);
  if (row.authorId !== authorId) throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);
  return row;
}

/**
 * Edits one's own message.
 *
 * Mentions are recomputed —whoever is removed from a message stops seeing it
 * highlighted— but they don't add to the counter again: editing isn't a way to notify
 * again.
 */
export async function editMessage(
  messageId: bigint,
  channelId: bigint,
  authorId: bigint,
  content: string,
  mentions: Mentions,
  /**
   * The author's rich embeds (a bot's, `/api/v10`), already cleaned: they replace the ones it
   * had. Without them, they stay as they are (the app never sends them).
   */
  richEmbeds?: readonly RichEmbed[],
  /**
   * A bot's components (0.0.27), already checked and resolved: they replace the ones it had
   * (`[]` removes them). `componentsV2` turns `IS_COMPONENTS_V2` on (it's never turned off).
   * Without them, they stay as they are. `attachments`: what happens to its files (U7); without
   * it, they stay.
   */
  bot: {
    readonly components?: readonly StoredComponent[] | undefined;
    readonly componentsV2?: boolean | undefined;
    /** Turns `SUPPRESS_EMBEDS` on: the previews go, as with `suppressEmbeds`. Never off. */
    readonly suppressEmbeds?: boolean | undefined;
    readonly attachments?: AttachmentChanges | undefined;
  } = {},
): Promise<Message> {
  const addedFlags =
    (bot.componentsV2 === true ? MessageFlag.IS_COMPONENTS_V2 : 0) |
    (bot.suppressEmbeds === true ? MessageFlag.SUPPRESS_EMBEDS : 0);
  const set = (embeds: readonly RichEmbed[] | undefined) => ({
    content,
    editedAt: new Date(),
    // The previews of the links that remain stay; those of the new ones are computed
    // afterwards (link-previews/index.ts), without making the edit wait.
    embeds: bot.suppressEmbeds === true ? [] : embedsThatRemain(content),
    mentionUserIds: mentions.userIds,
    mentionRoleIds: mentions.roleIds,
    mentionsEveryone: mentions.everyone,
    ...(embeds === undefined ? {} : { richEmbeds: embeds.length === 0 ? null : [...embeds] }),
    ...(bot.components === undefined
      ? {}
      : { components: bot.components.length === 0 ? null : [...bot.components] }),
    ...(addedFlags === 0 ? {} : { flags: sql`${schema.messages.flags} | ${addedFlags}` }),
  });
  const own = and(
    eq(schema.messages.id, messageId),
    eq(schema.messages.channelId, channelId),
    eq(schema.messages.authorId, authorId),
    isNull(schema.messages.deletedAt),
    // A poll isn't edited (docs/02, polls).
    sql`(${schema.messages.flags} & ${MessageFlag.HAS_POLL}) = 0`,
    // Only what someone wrote: a notice (a call, a pin, AutoMod's, which carries the
    // sender as author) isn't edited.
    // A bot's answers to its commands are its text too (0.0.26).
    inArray(schema.messages.type, [
      'default',
      'reply',
      'chat_input_command',
      'context_menu_command',
    ]),
  );
  // No poll: if it had one, it wouldn't have been edited. Its thread, if it has one: the
  // flag isn't known until the UPDATE returns, and asking by the primary key costs nothing
  // next to it (docs/02, threads).
  const extrasNow = () =>
    extrasOf([messageId], [authorId], null, [], undefined, messageStickerOf(messageId), authorId, [
      messageId,
    ]);

  // The `UPDATE` only touches the message if it's yours, from this channel and not deleted
  // (what `requireOwnMessage` used to check in a separate query), and at the same time the
  // author, the attachments and the reactions are fetched, which don't change when
  // editing: one round trip. When its files change (or its embeds point at them), the
  // transaction first and the rest after it.
  const changes = attachmentChangesOf(bot.attachments, richEmbeds);
  const [[row], extras] =
    changes === null
      ? await Promise.all([
          db.update(schema.messages).set(set(richEmbeds)).where(own).returning(),
          extrasNow(),
        ])
      : await editWithAttachments(messageId, changes, richEmbeds, (tx, embeds) =>
          tx.update(schema.messages).set(set(embeds)).where(own).returning(),
        ).then(async (rows) => [rows, await extrasNow()] as const);

  // It didn't touch anything: it's explained just like before (404 if it isn't there, 403
  // if it's someone else's, and if it's a poll, which isn't edited).
  if (!row) {
    const own = await requireOwnMessage(messageId, channelId, authorId);
    if ((own.flags & MessageFlag.HAS_POLL) !== 0) {
      throw new ApiError(ErrorCode.POLL_NOT_EDITABLE, 400);
    }
    throw new ApiError(ErrorCode.UNKNOWN_MESSAGE, 404);
  }

  // A bot's answer to a command: who used it, too (`interactionMetadata.user`). Only then, and
  // after the UPDATE: it isn't known before.
  const interactionUserId = interactionUserIdOf(row);
  const authors =
    interactionUserId === null || extras.authors.some((user) => user.id === interactionUserId)
      ? extras.authors
      : [
          ...extras.authors,
          ...(await db
            .select()
            .from(schema.users)
            .where(eq(schema.users.id, interactionUserId))
            .limit(1)),
        ];
  const [message] = withExtras([row], { ...extras, authors });
  if (!message) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
  return message;
}

/**
 * A message's files on an edit (a bot's or a webhook's, 0.0.27, U7; Discord's rule): with
 * `keep`, only those of its attachments stay and the rest go (their rows in the edit's
 * transaction, their objects after it); `add`, the new ones the API has just stored.
 */
export interface AttachmentChanges {
  /** The ids of its attachments that stay; null: all of them. */
  readonly keep: readonly bigint[] | null;
  readonly add?: NewAttachments | undefined;
}

/** What an edit has to do in a transaction, or null for the plain `UPDATE`. */
function attachmentChangesOf(
  attachments: AttachmentChanges | undefined,
  richEmbeds: readonly RichEmbed[] | undefined,
): AttachmentChanges | null {
  const changing =
    attachments !== undefined &&
    (attachments.keep !== null || (attachments.add?.files.length ?? 0) > 0);
  // `attachment://` images point at its files: they're read in the same transaction.
  if (!changing && !hasEmbedAttachmentReferences(richEmbeds ?? [])) return null;
  return attachments ?? { keep: null };
}

/** More than a message can have (10): a message's files never need another page. */
const ATTACHMENTS_PER_MESSAGE_CAP = 50;

/**
 * An edit that changes files: the message's `UPDATE` (by `update`, with the embeds'
 * `attachment://` images resolved to the files it'll have), and the rows of the files that go and
 * of the new ones, in one transaction; the objects that go, after it. If `update` touches
 * nothing (the message can't be edited), nothing else changes.
 */
async function editWithAttachments(
  messageId: bigint,
  changes: AttachmentChanges,
  richEmbeds: readonly RichEmbed[] | undefined,
  update: (tx: Transaction, embeds: readonly RichEmbed[] | undefined) => Promise<MessageRow[]>,
): Promise<MessageRow[]> {
  const keep = changes.keep;
  const added = changes.add?.files ?? [];
  const [rows, dropped] = await db.transaction(async (tx) => {
    // By `attachments_message_id_idx`: up to ten.
    const current = await tx
      .select({
        id: schema.attachments.id,
        filename: schema.attachments.filename,
        r2Key: schema.attachments.r2Key,
      })
      .from(schema.attachments)
      .where(eq(schema.attachments.messageId, messageId))
      .limit(ATTACHMENTS_PER_MESSAGE_CAP);
    const staying = keep === null ? current : current.filter((file) => keep.includes(file.id));
    const embeds =
      richEmbeds === undefined
        ? undefined
        : resolveEmbedAttachments(richEmbeds, (name) =>
            newAttachmentUrl([...staying, ...added], name),
          );
    const updated = await update(tx, embeds);
    if (updated.length === 0) return [updated, [] as string[]] as const;
    const gone = current.filter((file) => !staying.includes(file));
    if (gone.length > 0) {
      await tx.delete(schema.attachments).where(
        inArray(
          schema.attachments.id,
          gone.map((file) => file.id),
        ),
      );
    }
    if (changes.add !== undefined) await insertNewAttachments(tx, messageId, changes.add);
    return [updated, gone.map((file) => file.r2Key)] as const;
  });
  // As for a deleted message's: the objects after the transaction, without making it wait.
  disposeInBackground(dropped, { messageId });
  return rows;
}

/**
 * The previews that are still valid after changing the text, computed in the `UPDATE`
 * itself over what's stored: none if they were removed (`SUPPRESS_EMBEDS`), nothing if
 * they hadn't been computed yet, and otherwise, those of the links still in the text, in
 * their order. With `sql` because Drizzle doesn't walk a `jsonb`; before it was done in
 * JavaScript, with the row read in a separate query.
 */
function embedsThatRemain(content: string): SQL {
  const m = schema.messages;
  const urls = [...new Set(urlsForEmbeds(content, [env.WEB_ORIGIN]))];
  const remaining =
    urls.length === 0
      ? sql`'[]'::jsonb`
      : sql`coalesce((
          select jsonb_agg(vista order by orden)
          from jsonb_array_elements(${m.embeds}) with ordinality as e(vista, orden)
          where vista->>'url' in ${urls}
        ), '[]'::jsonb)`;
  return sql`case
    when (${m.flags} & ${MessageFlag.SUPPRESS_EMBEDS}) <> 0 then '[]'::jsonb
    when ${m.embeds} is null then null
    else ${remaining}
  end`;
}

/**
 * Edits a message an incoming webhook published, by its token (docs/02, incoming webhooks):
 * only one of **this** webhook's, from its channel and alive. What isn't sent stays as it was
 * (`content` and `richEmbeds`); the mentions are recomputed from the text, without adding to
 * the counters again (like editing one's own). Null if there's no such message.
 */
export async function editWebhookMessage(options: {
  readonly messageId: bigint;
  readonly channelId: bigint;
  readonly webhookId: bigint;
  readonly content: string | undefined;
  readonly richEmbeds: readonly RichEmbed[] | undefined;
  /** From the final text (`content`, or the one it had). */
  readonly mentions: (content: string) => Promise<Mentions>;
  /** What happens to its files (0.0.27, U7). Without it, they stay. */
  readonly attachments?: AttachmentChanges | undefined;
}): Promise<Message | null> {
  const { messageId, channelId, webhookId } = options;
  const current = await requireWebhookMessage(messageId, channelId, webhookId);
  if (current === null) return null;
  const content = options.content ?? current.content;
  const richEmbeds = options.richEmbeds ?? current.richEmbeds ?? [];
  if (
    content.trim() === '' &&
    richEmbeds.length === 0 &&
    (await filesAfterEdit(messageId, options.attachments)) === 0
  ) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      content: 'An empty message with no embeds isn’t a message.',
    });
  }
  const mentions = await options.mentions(content);
  const update = (client: Pick<Transaction, 'update'>, embeds: readonly RichEmbed[] | undefined) =>
    client
      .update(schema.messages)
      .set({
        content,
        richEmbeds: embeds === undefined || embeds.length === 0 ? null : [...embeds],
        editedAt: new Date(),
        embeds: embedsThatRemain(content),
        mentionUserIds: mentions.userIds,
        mentionRoleIds: mentions.roleIds,
        mentionsEveryone: mentions.everyone,
      })
      .where(
        and(
          eq(schema.messages.id, messageId),
          eq(schema.messages.channelId, channelId),
          eq(schema.messages.webhookId, webhookId),
          isNull(schema.messages.deletedAt),
        ),
      )
      .returning();
  const changes = attachmentChangesOf(options.attachments, richEmbeds);
  const [row] =
    changes === null
      ? await update(db, richEmbeds)
      : await editWithAttachments(messageId, changes, richEmbeds, update);
  if (!row) return null;
  return messageForEvent(row, webhookId);
}

/**
 * How many files a message will have after an edit: its own that stay and the new ones. Only
 * asked when it would otherwise be empty (by `attachments_message_id_idx`).
 */
export async function filesAfterEdit(
  messageId: bigint,
  changes: AttachmentChanges | undefined,
): Promise<number> {
  const added = changes?.add?.files.length ?? 0;
  if (added > 0) return added;
  const keep = changes?.keep ?? null;
  if (keep !== null && keep.length === 0) return 0;
  const rows = await db
    .select({ id: schema.attachments.id })
    .from(schema.attachments)
    .where(eq(schema.attachments.messageId, messageId))
    .limit(ATTACHMENTS_PER_MESSAGE_CAP);
  return keep === null ? rows.length : rows.filter((row) => keep.includes(row.id)).length;
}

/**
 * Deletes a message an incoming webhook published, by its token: the same tombstone as
 * deleting any message. Null if it isn't one of this webhook's, alive, in its channel.
 */
export async function deleteWebhookMessage(
  messageId: bigint,
  channelId: bigint,
  webhookId: bigint,
): Promise<MessageRow | null> {
  const row = await requireWebhookMessage(messageId, channelId, webhookId);
  if (row === null) return null;
  await turnIntoTombstone(row);
  return row;
}

/**
 * One of this webhook's messages, alive, in its channel. By the primary key, with the channel
 * and the webhook filtered on that row: no new index (docs/02, `messages`).
 */
async function requireWebhookMessage(
  messageId: bigint,
  channelId: bigint,
  webhookId: bigint,
): Promise<MessageRow | null> {
  const [row] = await db
    .select()
    .from(schema.messages)
    .where(
      and(
        eq(schema.messages.id, messageId),
        eq(schema.messages.channelId, channelId),
        eq(schema.messages.webhookId, webhookId),
        isNull(schema.messages.deletedAt),
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * Removes a message's link previews ("Remove previews", docs/02): it deletes
 * them and flags the message so they aren't computed again, not even when editing it.
 * Its author can do it and so can whoever manages the channel's messages.
 */
export async function suppressEmbeds(
  messageId: bigint,
  channelId: bigint,
  actorId: bigint,
  canManage: boolean,
): Promise<Message> {
  const row = canManage
    ? await requireMessage(messageId, channelId)
    : await requireOwnMessage(messageId, channelId, actorId);

  const [updated] = await db
    .update(schema.messages)
    .set({ embeds: [], flags: row.flags | MessageFlag.SUPPRESS_EMBEDS })
    .where(eq(schema.messages.id, messageId))
    .returning();
  if (!updated) throw new ApiError(ErrorCode.UNKNOWN_MESSAGE, 404);
  return messageForEvent(updated, row.authorId ?? actorId);
}

/**
 * Soft delete: a cron does the real purge (docs/02).
 *
 * Each one deletes their own; other people's, only whoever has `MANAGE_MESSAGES` in the
 * channel.
 */
export async function deleteMessage(
  messageId: bigint,
  channelId: bigint,
  actorId: bigint,
  canManage: boolean,
): Promise<{ readonly row: MessageRow; readonly removed: boolean }> {
  // It was already a tombstone: whoever manages messages removes it from the history (for
  // everyone). The author can't: their tombstone is what the others see that something
  // was there.
  const [tombstone] = await db
    .select()
    .from(schema.messages)
    .where(
      and(
        eq(schema.messages.id, messageId),
        eq(schema.messages.channelId, channelId),
        isNotNull(schema.messages.deletedAt),
        notRemoved,
      ),
    )
    .limit(1);
  if (tombstone) {
    if (!canManage) throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);
    await db
      .update(schema.messages)
      .set({ flags: tombstone.flags | MessageFlag.REMOVED })
      .where(eq(schema.messages.id, messageId));
    return { row: tombstone, removed: true };
  }

  const row = canManage
    ? await requireMessage(messageId, channelId)
    : await requireOwnMessage(messageId, channelId, actorId);
  // The AutoMod alert carries as author whoever sent the blocked content: deleting it is
  // only for whoever manages the messages, or anyone would delete the evidence of their
  // own.
  if (row.type === 'automod_alert' && !canManage) {
    throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);
  }
  // A ticket's welcome is its card, with its buttons: it isn't deleted on its own, the
  // whole ticket is deleted (docs/02, tickets). The other lines, like a pin notice.
  if (row.type === 'ticket_event' && row.ticketEvent?.action === 'opened') {
    throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);
  }

  await turnIntoTombstone(row);

  return { row, removed: false };
}

/**
 * Deletes several messages of one channel at once, for whoever manages them (the caller has
 * already checked `MANAGE_MESSAGES`): Discord's bulk delete. The same as deleting each one (a
 * tombstone each, `tombstoneInTransaction`), all in one transaction, and the attachments disposed
 * of after the commit. What isn't there is skipped without an error, as in Discord: an id of
 * another channel, one already deleted, or a ticket's welcome (it goes only with its ticket).
 * Returns the ids it deleted, in ascending order. By the `(channel_id, id)` index.
 */
export async function bulkDeleteMessages(
  channelId: bigint,
  messageIds: readonly bigint[],
): Promise<bigint[]> {
  if (messageIds.length === 0) return [];
  const rows = await db
    .select()
    .from(schema.messages)
    .where(
      and(
        eq(schema.messages.channelId, channelId),
        inArray(schema.messages.id, [...messageIds]),
        isNull(schema.messages.deletedAt),
      ),
    )
    .orderBy(asc(schema.messages.id))
    .limit(messageIds.length);
  const deletable = rows.filter(
    (row) => !(row.type === 'ticket_event' && row.ticketEvent?.action === 'opened'),
  );
  if (deletable.length === 0) return [];

  const detached = await db.transaction(async (tx) => {
    const all: { messageId: bigint; keys: string[] }[] = [];
    for (const row of deletable) {
      all.push({ messageId: row.id, keys: await tombstoneInTransaction(tx, row) });
    }
    return all;
  });
  // Message by message: a reported file is kept whichever message it belongs to.
  const { keys, context } = keysByMessage(detached);
  disposeInBackground(keys, context);
  return deletable.map((row) => row.id);
}

/**
 * Turns a message into a tombstone: what deleting it does, whoever deletes it (its author, a
 * moderator, the platform staff). Nothing of what it said is left: neither the text nor
 * its previews, reactions, poll or panels; and its attachments are detached, their files
 * disposed of after the commit.
 */
async function turnIntoTombstone(row: MessageRow): Promise<void> {
  const attachmentKeys = await db.transaction((tx) => tombstoneInTransaction(tx, row));
  disposeInBackground(attachmentKeys, { messageId: row.id });
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * The tombstone, inside a transaction the caller already has (the staff's decisions write
 * the removal and its decision together, docs/02). Returns the keys of its attachments'
 * objects: whoever calls disposes of them after the commit (`disposeInBackground`).
 */
export async function tombstoneInTransaction(tx: Transaction, row: MessageRow): Promise<string[]> {
  const messageId = row.id;
  // A deleted pinned message gets unpinned: a tombstone isn't pinned, and it doesn't
  // take a slot in the cap.
  // In a thread, one message less (docs/02, `message_count`), in this same transaction. It only
  // touches the row of a thread (NULL elsewhere), by the primary key. Only for a live message.
  if (row.deletedAt === null) {
    await tx
      .update(schema.channels)
      .set({ messageCount: sql`greatest(${schema.channels.messageCount} - 1, 0)` })
      .where(and(eq(schema.channels.id, row.channelId), isNotNull(schema.channels.messageCount)));
  }
  await tx
    .update(schema.messages)
    .set({
      deletedAt: new Date(),
      content: '',
      embeds: null,
      richEmbeds: null,
      components: null,
      pinnedAt: null,
      stickerId: null,
    })
    .where(eq(schema.messages.id, messageId));

  // The reactions go with it: there's no foreign key doing it, on purpose, because an FK
  // against the partitioned table would prevent DROP PARTITION.
  await tx.delete(schema.reactions).where(eq(schema.reactions.messageId, messageId));
  // Its poll and its votes (in cascade), the same: nothing is left of a tombstone.
  if ((row.flags & MessageFlag.HAS_POLL) !== 0) {
    await tx.delete(schema.polls).where(eq(schema.polls.messageId, messageId));
  }
  // The role panel, the same: once its message is deleted, its buttons grant nothing.
  if (row.type === 'role_panel') {
    await tx.delete(schema.rolePanels).where(eq(schema.rolePanels.messageId, messageId));
  }
  // And the ticket one: once its message is deleted, it opens no more (open tickets stay).
  if (row.type === 'ticket_panel') {
    await tx.delete(schema.ticketPanels).where(eq(schema.ticketPanels.messageId, messageId));
  }
  // Its text leaves the bell of whoever it mentioned or replied to (notifications.ts).
  await forgetExcerpts(tx, row);
  // Its attachments' rows, so they stop counting towards the uploader's storage; their
  // files, after the commit (docs/09, deleted files).
  return detachMessageAttachments(tx, messageId);
}

/**
 * Removes a message on the platform staff's behalf (admin panel), wherever it is. The same
 * as deleting it: before, only `deletedAt` was set, and the text kept being served with the
 * tombstone (docs/09, the 0.0.22 review). Returns the row, or `null` if there was nothing
 * left to remove.
 */
export async function tombstoneAsStaff(messageId: bigint): Promise<MessageRow | null> {
  const [row] = await db
    .select()
    .from(schema.messages)
    .where(and(eq(schema.messages.id, messageId), isNull(schema.messages.deletedAt)))
    .limit(1);
  if (!row) return null;
  await turnIntoTombstone(row);
  return row;
}

/**
 * Adds a reaction. Returns whether anything changed: a user reacts only once with each
 * emoji, and repeating it isn't an error but it isn't news either. The caller only emits
 * the event if it's `true`; otherwise, each client would add one that doesn't exist.
 */
export async function addReaction(
  messageId: bigint,
  channelId: bigint,
  userId: bigint,
  emoji: string,
): Promise<boolean> {
  // It's added only if the message is from this channel and not deleted (what
  // `requireMessage` used to check, in another query): an `INSERT … SELECT` from the
  // message.
  const m = schema.messages;
  const r = schema.reactions;
  const added = await db
    .insert(schema.reactions)
    .select(
      db
        .select({
          messageId: m.id,
          userId: sql<bigint>`${userId}::bigint`.as('user_id'),
          emoji: sql<string>`${emoji}::text`.as('emoji'),
          createdAt: sql<Date>`now()`.as('created_at'),
        })
        .from(m)
        .where(
          and(
            eq(m.id, messageId),
            eq(m.channelId, channelId),
            isNull(m.deletedAt),
            // A new emoji only while there are fewer than `MAX_REACTION_EMOJIS` (one already
            // there, always). Two new ones at the same instant can both get in: it's a cap
            // against flooding a message, not an exact count.
            sql`(exists (select 1 from ${r} where ${r.messageId} = ${m.id} and ${r.emoji} = ${emoji})
              or (select count(distinct ${r.emoji}) from ${r} where ${r.messageId} = ${m.id}) < ${MAX_REACTION_EMOJIS})`,
          ),
        )
        .limit(1),
    )
    .onConflictDoNothing()
    .returning({ messageId: schema.reactions.messageId });
  if (added.length > 0) return true;
  // Nothing new: either it was already there (not news), the message doesn't exist here
  // (404) or it already has every different emoji it can have.
  await requireMessage(messageId, channelId);
  const [mine] = await db
    .select({ emoji: r.emoji })
    .from(r)
    .where(and(eq(r.messageId, messageId), eq(r.userId, userId), eq(r.emoji, emoji)))
    .limit(1);
  if (!mine) throw new ApiError(ErrorCode.REACTION_LIMIT_REACHED, 400);
  return false;
}

/** Removes a reaction. Same as adding it: `false` if it wasn't there. */
export async function removeReaction(
  messageId: bigint,
  channelId: bigint,
  userId: bigint,
  emoji: string,
): Promise<boolean> {
  const m = schema.messages;
  const removed = await db
    .delete(schema.reactions)
    .where(
      and(
        eq(schema.reactions.messageId, messageId),
        eq(schema.reactions.userId, userId),
        eq(schema.reactions.emoji, emoji),
        // Only on a message from this channel and not deleted, like when adding it.
        exists(
          db
            .select({ id: m.id })
            .from(m)
            .where(and(eq(m.id, messageId), eq(m.channelId, channelId), isNull(m.deletedAt)))
            .limit(1),
        ),
      ),
    )
    .returning({ messageId: schema.reactions.messageId });
  if (removed.length > 0) return true;
  await requireMessage(messageId, channelId);
  return false;
}

/**
 * Removes a message's reactions in one go: all those of one emoji (`emoji`, with the
 * stored key) or all of them (`null`). For whoever manages the messages (docs/04): a
 * single `DELETE` by the `(message_id, emoji, user_id)` index or by the PK, without a
 * query per row and without fetching them (postgres.js's `count`, not a `RETURNING` of
 * thousands). Like `removeReaction`: only on a live message of this channel, and `false`
 * if there were none.
 */
export async function removeAllReactions(
  messageId: bigint,
  channelId: bigint,
  emoji: string | null,
): Promise<boolean> {
  const m = schema.messages;
  const r = schema.reactions;
  const result = await db.delete(r).where(
    and(
      eq(r.messageId, messageId),
      emoji === null ? undefined : eq(r.emoji, emoji),
      exists(
        db
          .select({ id: m.id })
          .from(m)
          .where(and(eq(m.id, messageId), eq(m.channelId, channelId), isNull(m.deletedAt)))
          .limit(1),
      ),
    ),
  );
  if (result.count > 0) return true;
  await requireMessage(messageId, channelId);
  return false;
}

/**
 * Marks how far someone has read.
 *
 * Computing unreads is comparing `channels.last_message_id` with this: two integers,
 * without counting rows (docs/02).
 */
export async function markRead(
  userId: bigint,
  channelId: bigint,
  messageId: bigint,
): Promise<void> {
  await db
    .insert(schema.readStates)
    .values({ userId, channelId, lastReadMessageId: messageId, mentionCount: 0 })
    .onConflictDoUpdate({
      target: [schema.readStates.userId, schema.readStates.channelId],
      // It only moves forward: reading something old again can't unmark the new. And
      // reading clears mentions: you've seen them.
      set: {
        mentionCount: 0,
        lastReadMessageId: sql`greatest(${schema.readStates.lastReadMessageId}, ${messageId})`,
      },
    });
}

/**
 * `markRead` for several channels in a single statement (marking a whole server as read),
 * with the same rule: it only moves forward and clears mentions.
 */
export async function markReadMany(
  userId: bigint,
  reads: readonly { readonly channelId: bigint; readonly messageId: bigint }[],
): Promise<void> {
  if (reads.length === 0) return;
  await db
    .insert(schema.readStates)
    .values(
      reads.map(({ channelId, messageId }) => ({
        userId,
        channelId,
        lastReadMessageId: messageId,
        mentionCount: 0,
      })),
    )
    .onConflictDoUpdate({
      target: [schema.readStates.userId, schema.readStates.channelId],
      // `excluded` is the row that was meant to go in: each channel's, not one for all.
      // Drizzle has no way to name it, hence the SQL.
      set: {
        mentionCount: 0,
        lastReadMessageId: sql`greatest(${schema.readStates.lastReadMessageId}, excluded.last_read_message_id)`,
      },
    });
}
